"""Model comparison & cost-performance (admin API `/admin/models/*`, migration 0060 `llm.model_quality`).

* `compare()` aggregates the usage ledger (`llm.usage`) per deployment (or logical model): calls, success / error rate,
  latency p50 / p95 (successful calls), cost per call, and — joined with task outcomes (`work.tasks.status`) — cost per
  successful task: total cost of this model's calls on tasks that completed ÷ number of those completed tasks.
* Benchmark quality scores (0–1 per model, produced by the evaluation runner's model-comparison reports) are ingested
  with `POST /admin/models/quality` and served with prices by `GET /admin/models/scores` (consumed by the Go router).
  Scores are global (`tenant_id = '_global'`) unless the caller sends `x-msn-tenant-id`; a tenant score wins over the
  global one for that tenant. Bench scores come from benchmark runs, never from tenant traffic (no cross-tenant learning).
"""
from __future__ import annotations

import asyncio
import datetime as dt
import json
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from typing import Any, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field

from .persistence import UsageRow, percentile

GLOBAL_TENANT = "_global"
APP_ROLE = "aeip_app"
GroupBy = Literal["deployment", "logical_model"]
TaskOutcome = Literal["succeeded", "failed", "open"]
_SUCCEEDED = frozenset({"completed"})
_FAILED = frozenset({"failed", "cancelled", "escalated"})


def classify_task_status(status: str | None) -> TaskOutcome:
    if status in _SUCCEEDED:
        return "succeeded"
    if status in _FAILED:
        return "failed"
    return "open"


# ---------------------------------------------------------------- quality scores
class QualityScoreIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    #: deployment ref (`provider/model`) or logical model id
    model: str = Field(min_length=1, max_length=200)
    score: float = Field(ge=0.0, le=1.0)
    samples: int | None = Field(default=None, ge=0)
    pass_rate: float | None = Field(default=None, ge=0.0, le=1.0)
    metrics: dict[str, float] = Field(default_factory=dict)


class QualityIngest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    suite: str = Field(min_length=1, max_length=200)
    source: str = Field(default="benchmark", min_length=1, max_length=100)
    run_id: str | None = Field(default=None, max_length=200)
    measured_at: dt.datetime | None = None
    scores: list[QualityScoreIn] = Field(min_length=1, max_length=500)


@dataclass
class QualityRecord:
    tenant_id: str
    model: str
    suite: str
    score: float
    source: str
    measured_at: str
    run_id: str | None = None
    samples: int | None = None
    pass_rate: float | None = None
    metrics: dict[str, float] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d["scope"] = "global" if self.tenant_id == GLOBAL_TENANT else "tenant"
        d.pop("tenant_id")
        return d


class QualityStore(Protocol):
    async def add(self, records: list[QualityRecord]) -> None: ...
    async def latest(self, tenant_id: str) -> list[QualityRecord]: ...


def _latest(records: list[QualityRecord]) -> list[QualityRecord]:
    best: dict[tuple[str, str], QualityRecord] = {}
    for r in records:
        k = (r.model, r.suite)
        if k not in best or r.measured_at >= best[k].measured_at:
            best[k] = r
    return list(best.values())


class InMemoryQualityStore:
    def __init__(self) -> None:
        self.records: list[QualityRecord] = []

    async def add(self, records: list[QualityRecord]) -> None:
        self.records.extend(records)

    async def latest(self, tenant_id: str) -> list[QualityRecord]:
        return _latest([r for r in self.records if r.tenant_id == tenant_id])


def _iso(v: Any) -> str:
    return v.isoformat().replace("+00:00", "Z") if hasattr(v, "isoformat") else str(v)


class _PgBase:
    def __init__(self, url: str) -> None:
        self.url = url
        self._pool: Any = None
        self._lock = threading.Lock()

    def _p(self) -> Any:
        with self._lock:
            if self._pool is None:
                from psycopg.rows import dict_row
                from psycopg_pool import ConnectionPool

                self._pool = ConnectionPool(self.url, min_size=1, max_size=2, kwargs={"row_factory": dict_row},
                                            open=True, timeout=5)
            return self._pool

    @contextmanager
    def _tx(self, tenant_id: str) -> Iterator[Any]:
        with self._p().connection() as conn, conn.transaction():
            conn.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant_id,))
            conn.execute(f"SET LOCAL ROLE {APP_ROLE}")
            yield conn

    async def close(self) -> None:
        if self._pool is not None:
            self._pool.close()


class PgQualityStore(_PgBase):
    def _add(self, records: list[QualityRecord]) -> None:
        if not records:
            return
        with self._tx(records[0].tenant_id) as conn:
            for r in records:
                conn.execute(
                    "INSERT INTO llm.model_quality (tenant_id, model, suite, score, samples, pass_rate, metrics, source, run_id, "
                    "measured_at) VALUES (%s, %s, %s, %s, %s, %s, %s::jsonb, %s, %s, %s)",
                    (r.tenant_id, r.model, r.suite, r.score, r.samples, r.pass_rate, json.dumps(r.metrics), r.source, r.run_id,
                     r.measured_at))

    async def add(self, records: list[QualityRecord]) -> None:
        await asyncio.to_thread(self._add, records)

    def _latest(self, tenant_id: str) -> list[QualityRecord]:
        with self._tx(tenant_id) as conn:
            rows = conn.execute(
                "SELECT DISTINCT ON (model, suite) model, suite, score, samples, pass_rate, metrics, source, run_id, measured_at "
                "FROM llm.model_quality ORDER BY model, suite, measured_at DESC").fetchall()
        return [QualityRecord(tenant_id, r["model"], r["suite"], float(r["score"]), r["source"], _iso(r["measured_at"]),
                              r["run_id"], r["samples"], None if r["pass_rate"] is None else float(r["pass_rate"]),
                              r["metrics"] if isinstance(r["metrics"], dict) else json.loads(r["metrics"] or "{}"))
                for r in rows]

    async def latest(self, tenant_id: str) -> list[QualityRecord]:
        return await asyncio.to_thread(self._latest, tenant_id)


# ---------------------------------------------------------------- task outcomes
class TaskOutcomes(Protocol):
    async def outcomes(self, tenant_id: str, task_ids: list[str]) -> dict[str, TaskOutcome]: ...


class InMemoryTaskOutcomes:
    def __init__(self, statuses: dict[tuple[str, str], str] | None = None) -> None:
        self.statuses = statuses or {}

    async def outcomes(self, tenant_id: str, task_ids: list[str]) -> dict[str, TaskOutcome]:
        return {t: classify_task_status(self.statuses.get((tenant_id, t))) for t in task_ids if (tenant_id, t) in self.statuses}


class PgTaskOutcomes(_PgBase):
    """Reads `work.tasks.status` (RLS, tenant transaction). Unknown task ids are simply absent (outcome unknown)."""

    def _outcomes(self, tenant_id: str, task_ids: list[str]) -> dict[str, TaskOutcome]:
        with self._tx(tenant_id) as conn:
            rows = conn.execute("SELECT task_id, status FROM work.tasks WHERE task_id = ANY(%s)", (task_ids,)).fetchall()
        return {r["task_id"]: classify_task_status(r["status"]) for r in rows}

    async def outcomes(self, tenant_id: str, task_ids: list[str]) -> dict[str, TaskOutcome]:
        if not task_ids:
            return {}
        return await asyncio.to_thread(self._outcomes, tenant_id, task_ids)


# ---------------------------------------------------------------- comparison
@dataclass
class ModelComparison:
    model: str
    provider: str | None
    logical_model: str | None
    calls: int = 0
    ok: int = 0
    errors: int = 0
    success_rate: float | None = None
    error_rate: float | None = None
    p50_ms: float | None = None
    p95_ms: float | None = None
    cost_usd: float = 0.0
    cost_per_call: float | None = None
    tokens_in: int = 0
    tokens_out: int = 0
    tasks: int = 0
    tasks_succeeded: int = 0
    tasks_failed: int = 0
    task_success_rate: float | None = None
    cost_per_successful_task: float | None = None
    error_classes: dict[str, int] = field(default_factory=dict)
    quality: dict[str, Any] | None = None
    price: dict[str, Any] | None = None


def compare(rows: list[UsageRow], outcomes: dict[str, TaskOutcome], group_by: GroupBy = "deployment") -> list[ModelComparison]:
    """Per-model aggregates over ledger rows that reached a model (rows without a deployment — refusals before routing —
    are excluded). Rates are over those calls; `success_rate` counts status `ok`."""
    groups: dict[str, list[UsageRow]] = {}
    for r in rows:
        if not r.deployment:
            continue
        key = (r.logical_model or r.deployment) if group_by == "logical_model" else r.deployment
        groups.setdefault(key, []).append(r)
    out: list[ModelComparison] = []
    for key, rs in sorted(groups.items()):
        ok = [r for r in rs if r.status == "ok"]
        lat = [float(r.latency_ms) for r in ok]
        cost = sum(r.cost_usd for r in rs)
        classes: dict[str, int] = {}
        for r in rs:
            if r.error_class:
                classes[r.error_class] = classes.get(r.error_class, 0) + 1
        task_ids = {r.task_id for r in rs if r.task_id}
        succeeded = {t for t in task_ids if outcomes.get(t) == "succeeded"}
        failed = {t for t in task_ids if outcomes.get(t) == "failed"}
        succ_cost = sum(r.cost_usd for r in rs if r.task_id in succeeded)
        providers = {r.provider for r in rs if r.provider}
        logicals = {r.logical_model for r in rs if r.logical_model}
        n = len(rs)
        decided = len(succeeded) + len(failed)
        out.append(ModelComparison(
            model=key, provider=next(iter(providers)) if len(providers) == 1 else None,
            logical_model=next(iter(logicals)) if len(logicals) == 1 else None,
            calls=n, ok=len(ok), errors=n - len(ok), success_rate=round(len(ok) / n, 4), error_rate=round((n - len(ok)) / n, 4),
            p50_ms=percentile(lat, 0.5), p95_ms=percentile(lat, 0.95), cost_usd=round(cost, 8),
            cost_per_call=round(cost / n, 8), tokens_in=sum(r.tokens_in + r.cache_read_tokens + r.cache_write_tokens for r in rs),
            tokens_out=sum(r.tokens_out for r in rs), tasks=len(task_ids), tasks_succeeded=len(succeeded),
            tasks_failed=len(failed), task_success_rate=round(len(succeeded) / decided, 4) if decided else None,
            cost_per_successful_task=round(succ_cost / len(succeeded), 8) if succeeded else None, error_classes=classes))
    return out


def quality_for(model: str, logical: str | None, tenant_scores: list[QualityRecord],
                global_scores: list[QualityRecord], suite: str | None = None) -> QualityRecord | None:
    """Most recent score for the deployment ref, else its logical model; a tenant score wins over a global one."""
    for pool in (tenant_scores, global_scores):
        for key in (model, logical):
            if not key:
                continue
            hits = [r for r in pool if r.model == key and (suite is None or r.suite == suite)]
            if hits:
                return max(hits, key=lambda r: r.measured_at)
    return None
