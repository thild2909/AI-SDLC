"""Postgres persistence of the gateway (migration 0021): usage ledger `llm.usage` (append-only, one row per LLM call)
and routing overrides `llm.routing_overrides` (versioned, one active per tenant). Every statement runs in a tenant
transaction (`app.tenant_id` + `SET LOCAL ROLE aeip_app`) so Row Level Security applies.

psycopg is synchronous; calls run in a worker thread (`asyncio.to_thread`). The ledger never fails a request: write
errors are counted (`msn_mgw_ledger_errors_total`) and logged. In-memory twins are used in tests and when
`MSN_MODEL_GATEWAY_PERSISTENCE=memory`.
"""
from __future__ import annotations

import asyncio
import datetime as dt
import json
import math
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from typing import Any, Literal, Protocol

import structlog

from .overrides import ActiveOverride, RoutingOverride, override_hash

log = structlog.get_logger(__name__)
UsageStatus = Literal["ok", "error", "denied", "rate_limited", "budget_exceeded", "unavailable"]
APP_ROLE = "aeip_app"


@dataclass
class UsageRow:
    usage_id: str
    tenant_id: str
    request_id: str
    endpoint: str
    requested_model: str
    status: UsageStatus
    created_at: str
    project_id: str | None = None
    task_id: str | None = None
    run_id: str | None = None
    agent_role: str | None = None
    tier: str | None = None
    logical_model: str | None = None
    provider: str | None = None
    deployment: str | None = None
    tokens_in: int = 0
    tokens_out: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    cost_usd: float = 0.0
    latency_ms: int = 0
    error_class: str | None = None
    cache_hit: bool = False
    failover: bool = False
    stream: bool = False


@dataclass
class DeploymentStats:
    deployment: str
    calls: int = 0
    errors: int = 0
    rate_limited: int = 0
    p50_ms: float | None = None
    p90_ms: float | None = None
    cost_usd: float = 0.0
    tokens: int = 0
    error_classes: dict[str, int] = field(default_factory=dict)


def percentile(values: list[float], p: float) -> float | None:
    """Linear-interpolated percentile (same definition as Postgres percentile_cont)."""
    if not values:
        return None
    xs = sorted(values)
    k = (len(xs) - 1) * p
    lo, hi = math.floor(k), math.ceil(k)
    return xs[lo] if lo == hi else xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def summarize(rows: list[UsageRow]) -> list[DeploymentStats]:
    by: dict[str, list[UsageRow]] = {}
    for r in rows:
        by.setdefault(r.deployment or "(none)", []).append(r)
    out: list[DeploymentStats] = []
    for dep, rs in sorted(by.items()):
        lat = [float(r.latency_ms) for r in rs if r.status == "ok"]
        classes: dict[str, int] = {}
        for r in rs:
            if r.error_class:
                classes[r.error_class] = classes.get(r.error_class, 0) + 1
        out.append(DeploymentStats(
            deployment=dep, calls=len(rs), errors=sum(1 for r in rs if r.status != "ok"),
            rate_limited=sum(1 for r in rs if r.status == "rate_limited"), p50_ms=percentile(lat, 0.5),
            p90_ms=percentile(lat, 0.9), cost_usd=round(sum(r.cost_usd for r in rs), 8),
            tokens=sum(r.tokens_in + r.tokens_out + r.cache_read_tokens + r.cache_write_tokens for r in rs),
            error_classes=classes))
    return out


class UsageLedger(Protocol):
    async def record(self, row: UsageRow) -> None: ...
    async def recent(self, tenant_id: str, since: str, limit: int = 5000) -> list[UsageRow]: ...


class OverrideStore(Protocol):
    async def active(self, tenant_id: str) -> ActiveOverride | None: ...
    async def put(self, tenant_id: str, o: RoutingOverride, *, applied_by: str, expected_version: int | None,
                  change_id: str | None, approval_id: str | None) -> ActiveOverride: ...


class VersionConflict(Exception):
    def __init__(self, current: int) -> None:
        super().__init__(f"active override version is {current}")
        self.current = current


# ---------------------------------------------------------------- in-memory twins
class InMemoryUsageLedger:
    def __init__(self) -> None:
        self.rows: list[UsageRow] = []

    async def record(self, row: UsageRow) -> None:
        self.rows.append(row)

    async def recent(self, tenant_id: str, since: str, limit: int = 5000) -> list[UsageRow]:
        return [r for r in self.rows if r.tenant_id == tenant_id and r.created_at >= since][-limit:]


class InMemoryOverrideStore:
    def __init__(self) -> None:
        self.versions: dict[str, list[ActiveOverride]] = {}
        self._lock = asyncio.Lock()

    async def active(self, tenant_id: str) -> ActiveOverride | None:
        v = self.versions.get(tenant_id)
        return v[-1] if v else None

    async def put(self, tenant_id: str, o: RoutingOverride, *, applied_by: str, expected_version: int | None,
                  change_id: str | None, approval_id: str | None) -> ActiveOverride:
        async with self._lock:
            cur = self.versions.get(tenant_id, [])
            current = cur[-1].version if cur else 0
            if expected_version is not None and expected_version != current:
                raise VersionConflict(current)
            a = ActiveOverride(tenant_id, current + 1, o, applied_by, _now(), change_id, approval_id)
            self.versions.setdefault(tenant_id, []).append(a)
            return a


def _now() -> str:
    return dt.datetime.now(dt.UTC).isoformat().replace("+00:00", "Z")


# ---------------------------------------------------------------- Postgres
class _Pg:
    def __init__(self, url: str) -> None:
        self.url = url
        self._pool: Any = None
        self._lock = threading.Lock()

    def pool(self) -> Any:
        with self._lock:
            if self._pool is None:
                try:
                    from psycopg.rows import dict_row
                    from psycopg_pool import ConnectionPool
                except ImportError as e:  # pragma: no cover - psycopg comes with the uv workspace venv
                    raise RuntimeError("psycopg[pool] is required for MSN_MODEL_GATEWAY_PERSISTENCE=postgres") from e
                self._pool = ConnectionPool(self.url, min_size=1, max_size=4, kwargs={"row_factory": dict_row},
                                            open=True, timeout=5)
            return self._pool

    @contextmanager
    def tenant_tx(self, tenant_id: str) -> Iterator[Any]:
        if not tenant_id:
            raise ValueError("tenant_id is required")
        with self.pool().connection() as conn, conn.transaction():
            conn.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant_id,))
            conn.execute(f"SET LOCAL ROLE {APP_ROLE}")
            yield conn

    def close(self) -> None:
        if self._pool is not None:
            self._pool.close()


_USAGE_COLS = ("usage_id", "tenant_id", "request_id", "project_id", "task_id", "run_id", "agent_role", "endpoint",
               "requested_model", "tier", "logical_model", "provider", "deployment", "tokens_in", "tokens_out",
               "cache_read_tokens", "cache_write_tokens", "cost_usd", "latency_ms", "status", "error_class", "cache_hit",
               "failover", "stream", "created_at")


class PgUsageLedger:
    def __init__(self, url: str, on_error: Any = None) -> None:
        self.pg = _Pg(url)
        self.on_error = on_error

    def _insert(self, row: UsageRow) -> None:
        d = asdict(row)
        with self.pg.tenant_tx(row.tenant_id) as conn:
            conn.execute(f"INSERT INTO llm.usage ({', '.join(_USAGE_COLS)}) VALUES ({', '.join(['%s'] * len(_USAGE_COLS))}) "
                         "ON CONFLICT (tenant_id, request_id) DO NOTHING", tuple(d[c] for c in _USAGE_COLS))

    async def record(self, row: UsageRow) -> None:
        try:
            await asyncio.to_thread(self._insert, row)
        except Exception as e:  # noqa: BLE001 - the ledger must never fail an LLM call
            log.error("usage ledger write failed", error=str(e)[:300], tenant=row.tenant_id)
            if self.on_error:
                self.on_error()

    def _recent(self, tenant_id: str, since: str, limit: int) -> list[UsageRow]:
        with self.pg.tenant_tx(tenant_id) as conn:
            rows = conn.execute(f"SELECT {', '.join(_USAGE_COLS)} FROM llm.usage WHERE created_at >= %s "
                                "ORDER BY created_at DESC LIMIT %s", (since, limit)).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["cost_usd"] = float(d["cost_usd"])
            d["created_at"] = d["created_at"].isoformat() if hasattr(d["created_at"], "isoformat") else str(d["created_at"])
            out.append(UsageRow(**d))
        return out

    async def recent(self, tenant_id: str, since: str, limit: int = 5000) -> list[UsageRow]:
        return await asyncio.to_thread(self._recent, tenant_id, since, limit)

    def _by_request(self, tenant_id: str, request_id: str) -> UsageRow | None:
        with self.pg.tenant_tx(tenant_id) as conn:
            r = conn.execute(f"SELECT {', '.join(_USAGE_COLS)} FROM llm.usage WHERE request_id = %s", (request_id,)).fetchone()
        if not r:
            return None
        d = dict(r)
        d["cost_usd"] = float(d["cost_usd"])
        d["created_at"] = d["created_at"].isoformat() if hasattr(d["created_at"], "isoformat") else str(d["created_at"])
        return UsageRow(**d)

    async def by_request(self, tenant_id: str, request_id: str) -> UsageRow | None:
        return await asyncio.to_thread(self._by_request, tenant_id, request_id)

    async def close(self) -> None:
        self.pg.close()


class PgOverrideStore:
    """Active override per tenant with a short TTL cache (multi-replica gateways converge within `ttl_s`)."""

    def __init__(self, url: str, ttl_s: float = 30.0, clock: Any = None) -> None:
        import time

        self.pg = _Pg(url)
        self.ttl = ttl_s
        self.clock = clock or time.monotonic
        self._cache: dict[str, tuple[float, ActiveOverride | None]] = {}

    def _row(self, tenant_id: str, r: dict[str, Any]) -> ActiveOverride:
        doc = r["doc"] if isinstance(r["doc"], dict) else json.loads(r["doc"])
        created = r["created_at"].isoformat() if hasattr(r["created_at"], "isoformat") else str(r["created_at"])
        return ActiveOverride(tenant_id, int(r["version"]), RoutingOverride.model_validate(doc), r["applied_by"], created,
                              r.get("change_id"), r.get("approval_id"))

    def _active(self, tenant_id: str) -> ActiveOverride | None:
        with self.pg.tenant_tx(tenant_id) as conn:
            r = conn.execute("SELECT version, doc, applied_by, created_at, change_id, approval_id FROM llm.routing_overrides "
                             "WHERE status = 'active'").fetchone()
        if not r:
            return None
        try:
            return self._row(tenant_id, r)
        except Exception as e:  # noqa: BLE001 - a corrupt row must not break routing: base policy applies
            log.error("ignoring invalid routing override", tenant=tenant_id, error=str(e)[:300])
            return None

    async def active(self, tenant_id: str) -> ActiveOverride | None:
        hit = self._cache.get(tenant_id)
        now = self.clock()
        if hit and now - hit[0] < self.ttl:
            return hit[1]
        try:
            a = await asyncio.to_thread(self._active, tenant_id)
        except Exception as e:  # noqa: BLE001 - DB down: keep the last known override (or none)
            log.warning("routing override lookup failed", tenant=tenant_id, error=str(e)[:200])
            return hit[1] if hit else None
        self._cache[tenant_id] = (now, a)
        return a

    def _put(self, tenant_id: str, o: RoutingOverride, applied_by: str, expected_version: int | None,
             change_id: str | None, approval_id: str | None) -> ActiveOverride:
        with self.pg.tenant_tx(tenant_id) as conn:
            conn.execute("SELECT pg_advisory_xact_lock(hashtext('llm.routing_overrides:' || %s))", (tenant_id,))
            r = conn.execute("SELECT coalesce(max(version), 0) AS v FROM llm.routing_overrides").fetchone()
            current_max = int(r["v"])
            act = conn.execute("SELECT version FROM llm.routing_overrides WHERE status = 'active'").fetchone()
            current = int(act["version"]) if act else 0
            if expected_version is not None and expected_version != current:
                raise VersionConflict(current)
            conn.execute("UPDATE llm.routing_overrides SET status = 'superseded' WHERE status = 'active'")
            row = conn.execute(
                "INSERT INTO llm.routing_overrides (tenant_id, version, status, doc, doc_hash, applied_by, change_id, "
                "approval_id) VALUES (%s, %s, 'active', %s::jsonb, %s, %s, %s, %s) RETURNING version, doc, applied_by, "
                "created_at, change_id, approval_id",
                (tenant_id, current_max + 1, json.dumps(o.model_dump(mode="json")), override_hash(o), applied_by, change_id,
                 approval_id)).fetchone()
        return self._row(tenant_id, row)

    async def put(self, tenant_id: str, o: RoutingOverride, *, applied_by: str, expected_version: int | None,
                  change_id: str | None, approval_id: str | None) -> ActiveOverride:
        a = await asyncio.to_thread(self._put, tenant_id, o, applied_by, expected_version, change_id, approval_id)
        self._cache[tenant_id] = (self.clock(), a)
        return a

    async def close(self) -> None:
        self.pg.close()


async def usage_by_request(ledger: UsageLedger, tenant_id: str, request_id: str) -> UsageRow | None:
    """The ledger row of one call (prompt log detail view). Uses `by_request` when the ledger has it."""
    fn = getattr(ledger, "by_request", None)
    if fn is not None:
        return await fn(tenant_id, request_id)
    return next((r for r in await ledger.recent(tenant_id, "", 100_000) if r.request_id == request_id), None)
