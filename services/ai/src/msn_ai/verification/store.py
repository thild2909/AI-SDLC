"""Attribution persistence: `exec.failure_attributions` (migration 0005) with RLS via `core.db.tenant_tx`."""
from __future__ import annotations

import json
import threading
from typing import Any, Protocol

from psycopg_pool import ConnectionPool

from ..core.db import tenant_tx
from ..core.vocabulary import DecidedBy
from ..knowledge.model import iso
from .types import AttributionRecord, FailureClass, Outcome, RecoveryPlan


class AttributionStore(Protocol):
    def save(self, rec: AttributionRecord) -> None: ...
    def get(self, tenant_id: str, attribution_id: str) -> AttributionRecord | None: ...
    def list_by_task(self, tenant_id: str, task_id: str) -> list[AttributionRecord]: ...
    def set_outcome(self, tenant_id: str, attribution_id: str, outcome: Outcome) -> None: ...
    def class_counts(self, tenant_id: str) -> dict[str, dict[str, int]]: ...


def _counts(recs: list[AttributionRecord]) -> dict[str, dict[str, int]]:
    out: dict[str, dict[str, int]] = {}
    for r in recs:
        c = out.setdefault(r.cls.value, {"total": 0, "recovered": 0, "escalated": 0, "failed": 0})
        c["total"] += 1
        if r.outcome:
            c[r.outcome] += 1
    return out


class InMemoryAttributionStore:
    def __init__(self) -> None:
        self._rows: dict[str, AttributionRecord] = {}
        self._lock = threading.Lock()

    def save(self, rec: AttributionRecord) -> None:
        with self._lock:
            self._rows[rec.attribution_id] = rec

    def get(self, tenant_id: str, attribution_id: str) -> AttributionRecord | None:
        r = self._rows.get(attribution_id)
        return r if r is not None and r.tenant_id == tenant_id else None

    def list_by_task(self, tenant_id: str, task_id: str) -> list[AttributionRecord]:
        return sorted((r for r in self._rows.values() if r.tenant_id == tenant_id and r.task_id == task_id),
                      key=lambda r: (r.attempt, r.created_at))

    def set_outcome(self, tenant_id: str, attribution_id: str, outcome: Outcome) -> None:
        with self._lock:
            r = self.get(tenant_id, attribution_id)
            if r is not None:
                self._rows[attribution_id] = r.model_copy(update={"outcome": outcome})

    def class_counts(self, tenant_id: str) -> dict[str, dict[str, int]]:
        return _counts([r for r in self._rows.values() if r.tenant_id == tenant_id])


_COLS = ("attribution_id, tenant_id, task_id, attempt, class, confidence, decided_by, root_cause, root_cause_key, "
         "signature, workspace_fingerprint, signals, evidence_ids, similar_memory_ids, recovery_plan, outcome, "
         "created_at")


def _row(r: dict[str, Any]) -> AttributionRecord:
    plan = r["recovery_plan"]
    plan = json.loads(plan) if isinstance(plan, str) else plan
    created = r["created_at"]
    return AttributionRecord(
        attribution_id=r["attribution_id"], tenant_id=r["tenant_id"], task_id=r["task_id"], attempt=r["attempt"],
        cls=FailureClass(r["class"]), confidence=float(r["confidence"]), decided_by=DecidedBy(r["decided_by"]),
        root_cause=r["root_cause"] or "", root_cause_key=r["root_cause_key"] or "", signature=r["signature"] or "",
        signals=list(r["signals"] or []), evidence_ids=list(r["evidence_ids"] or []),
        similar_memory_ids=list(r["similar_memory_ids"] or []), recovery_plan=RecoveryPlan.model_validate(plan),
        workspace_fingerprint=r["workspace_fingerprint"], outcome=r["outcome"],
        created_at=created if isinstance(created, str) else iso(created),
    )


class PgAttributionStore:
    """Every statement runs in `tenant_tx` (app.tenant_id + SET LOCAL ROLE aeip_app) so RLS applies."""

    def __init__(self, pool: ConnectionPool | None = None) -> None:
        self._pool = pool

    def save(self, rec: AttributionRecord) -> None:
        with tenant_tx(rec.tenant_id, self._pool) as conn:
            conn.execute(
                f"INSERT INTO exec.failure_attributions ({_COLS}) VALUES "
                "(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s::jsonb,%s,%s) "
                "ON CONFLICT (attribution_id) DO NOTHING",
                (rec.attribution_id, rec.tenant_id, rec.task_id, rec.attempt, rec.cls.value, rec.confidence,
                 rec.decided_by.value, rec.root_cause, rec.root_cause_key, rec.signature, rec.workspace_fingerprint,
                 rec.signals, rec.evidence_ids, rec.similar_memory_ids, rec.recovery_plan.model_dump_json(),
                 rec.outcome, rec.created_at))

    def get(self, tenant_id: str, attribution_id: str) -> AttributionRecord | None:
        with tenant_tx(tenant_id, self._pool) as conn:
            cur = conn.execute(f"SELECT {_COLS} FROM exec.failure_attributions WHERE attribution_id = %s",
                               (attribution_id,))
            row = cur.fetchone()
        return _row(row) if row else None  # type: ignore[arg-type]

    def list_by_task(self, tenant_id: str, task_id: str) -> list[AttributionRecord]:
        with tenant_tx(tenant_id, self._pool) as conn:
            rows = conn.execute(f"SELECT {_COLS} FROM exec.failure_attributions WHERE task_id = %s "
                                "ORDER BY attempt, created_at", (task_id,)).fetchall()
        return [_row(r) for r in rows]  # type: ignore[arg-type]

    def set_outcome(self, tenant_id: str, attribution_id: str, outcome: Outcome) -> None:
        with tenant_tx(tenant_id, self._pool) as conn:
            conn.execute("UPDATE exec.failure_attributions SET outcome = %s WHERE attribution_id = %s",
                         (outcome, attribution_id))

    def class_counts(self, tenant_id: str) -> dict[str, dict[str, int]]:
        with tenant_tx(tenant_id, self._pool) as conn:
            rows = conn.execute(f"SELECT {_COLS} FROM exec.failure_attributions").fetchall()
        return _counts([_row(r) for r in rows])  # type: ignore[arg-type]
