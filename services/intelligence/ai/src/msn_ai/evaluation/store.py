"""Evaluation persistence (migration 0014): benchmark reports + Loop C, RLS via `core.db.tenant_tx`."""
from __future__ import annotations

import json
import threading
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Protocol

from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool

from ..core.db import tenant_tx
from .loop_c import Adoption, CandidateChange
from .report import BenchmarkReport


@dataclass(frozen=True)
class StoredReport:
    """Listing row of a stored report (read API: console, CI, model comparison)."""
    report: BenchmarkReport
    gate_exit_code: int | None
    created_at: str


class ReportStore(Protocol):
    def save(self, tenant_id: str, report: BenchmarkReport, gate_exit_code: int | None = None) -> None: ...
    def get(self, tenant_id: str, report_id: str) -> BenchmarkReport | None: ...
    def latest(self, tenant_id: str, config: str, heldout: bool | None = None,
               simulated: bool | None = None) -> BenchmarkReport | None: ...
    # optional (read API): newest first
    # def list(self, tenant_id, config=None, simulated=None, limit=50) -> list[StoredReport]
    # def gate_exit_code(self, tenant_id, report_id) -> int | None


class InMemoryReportStore:
    def __init__(self) -> None:
        self._rows: list[tuple[str, BenchmarkReport, int | None]] = []
        self._at: dict[str, str] = {}
        self._lock = threading.Lock()

    def save(self, tenant_id: str, report: BenchmarkReport, gate_exit_code: int | None = None) -> None:
        with self._lock:
            self._rows = [r for r in self._rows if not (r[0] == tenant_id and r[1].report_id == report.report_id)]
            self._rows.append((tenant_id, report, gate_exit_code))
            self._at.setdefault(report.report_id, datetime.now(UTC).isoformat())

    def list(self, tenant_id: str, config: str | None = None, simulated: bool | None = None,
             limit: int = 50) -> list[StoredReport]:
        rows = [StoredReport(r, g, self._at.get(r.report_id, "")) for t, r, g in reversed(self._rows)
                if t == tenant_id and (config is None or r.metadata.config == config)
                and (simulated is None or r.metadata.simulated == simulated)]
        return rows[:max(1, limit)]

    def gate_exit_code(self, tenant_id: str, report_id: str) -> int | None:
        return next((g for t, r, g in self._rows if t == tenant_id and r.report_id == report_id), None)

    def get(self, tenant_id: str, report_id: str) -> BenchmarkReport | None:
        return next((r for t, r, _ in self._rows if t == tenant_id and r.report_id == report_id), None)

    def latest(self, tenant_id: str, config: str, heldout: bool | None = None,
               simulated: bool | None = None) -> BenchmarkReport | None:
        rows = [r for t, r, _ in self._rows if t == tenant_id and r.metadata.config == config
                and (heldout is None or r.metadata.heldout == heldout)
                and (simulated is None or r.metadata.simulated == simulated)]
        return rows[-1] if rows else None


class PgReportStore:
    def __init__(self, pool: ConnectionPool | None = None) -> None:
        self._pool = pool

    def save(self, tenant_id: str, report: BenchmarkReport, gate_exit_code: int | None = None) -> None:
        with tenant_tx(tenant_id, self._pool) as conn:
            conn.execute(
                "INSERT INTO evaluation.benchmark_reports (report_id, tenant_id, config, revision, heldout, simulated, "
                "report, gate_exit_code) VALUES (%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT (report_id) DO UPDATE SET "
                "gate_exit_code = EXCLUDED.gate_exit_code",
                (report.report_id, tenant_id, report.metadata.config, report.metadata.revision, report.metadata.heldout,
                 report.metadata.simulated, Jsonb(json.loads(report.model_dump_json())), gate_exit_code))

    def _one(self, tenant_id: str, sql: str, params: tuple[Any, ...]) -> BenchmarkReport | None:
        with tenant_tx(tenant_id, self._pool) as conn:
            row: Any = conn.execute(sql, params).fetchone()
        return BenchmarkReport.model_validate(row["report"]) if row else None

    def get(self, tenant_id: str, report_id: str) -> BenchmarkReport | None:
        return self._one(tenant_id, "SELECT report FROM evaluation.benchmark_reports WHERE report_id = %s", (report_id,))

    def list(self, tenant_id: str, config: str | None = None, simulated: bool | None = None,
             limit: int = 50) -> list[StoredReport]:
        sql = ("SELECT report, gate_exit_code, created_at FROM evaluation.benchmark_reports WHERE (%s::text IS NULL OR "
               "config = %s) AND (%s::boolean IS NULL OR simulated = %s) ORDER BY created_at DESC LIMIT %s")
        with tenant_tx(tenant_id, self._pool) as conn:
            rows: Any = conn.execute(sql, (config, config, simulated, simulated, max(1, min(limit, 500)))).fetchall()
        return [StoredReport(BenchmarkReport.model_validate(r["report"]), r["gate_exit_code"],
                             r["created_at"].isoformat()) for r in rows]

    def gate_exit_code(self, tenant_id: str, report_id: str) -> int | None:
        with tenant_tx(tenant_id, self._pool) as conn:
            row: Any = conn.execute("SELECT gate_exit_code FROM evaluation.benchmark_reports WHERE report_id = %s",
                                    (report_id,)).fetchone()
        return row["gate_exit_code"] if row else None

    def latest(self, tenant_id: str, config: str, heldout: bool | None = None,
               simulated: bool | None = None) -> BenchmarkReport | None:
        sql = "SELECT report FROM evaluation.benchmark_reports WHERE config = %s"
        params: list[Any] = [config]
        if heldout is not None:
            sql += " AND heldout = %s"
            params.append(heldout)
        if simulated is not None:
            sql += " AND simulated = %s"
            params.append(simulated)
        return self._one(tenant_id, sql + " ORDER BY created_at DESC LIMIT 1", tuple(params))


class PgLoopCStore:
    """LoopCStore on evaluation.loop_c_* tables; the audit log is append-only (UPDATE/DELETE revoked)."""

    def __init__(self, pool: ConnectionPool | None = None) -> None:
        self._pool = pool

    def save(self, c: CandidateChange) -> None:
        with tenant_tx(c.tenant_id, self._pool) as conn:
            conn.execute(
                "INSERT INTO evaluation.loop_c_candidates (candidate_id, tenant_id, kind, target, base_version, state, "
                "proposed_by, doc, created_at, updated_at) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) "
                "ON CONFLICT (candidate_id) DO UPDATE SET state = EXCLUDED.state, doc = EXCLUDED.doc, "
                "updated_at = EXCLUDED.updated_at",
                (c.candidate_id, c.tenant_id, c.kind.value, c.target, c.base_version, c.state.value, c.proposed_by,
                 Jsonb(json.loads(c.model_dump_json())), c.created_at, c.updated_at))

    def get(self, tenant_id: str, candidate_id: str) -> CandidateChange | None:
        with tenant_tx(tenant_id, self._pool) as conn:
            row: Any = conn.execute("SELECT doc FROM evaluation.loop_c_candidates WHERE candidate_id = %s",
                                    (candidate_id,)).fetchone()
        return CandidateChange.model_validate(row["doc"]) if row else None

    def list_candidates(self, tenant_id: str, target: str | None = None) -> list[CandidateChange]:
        with tenant_tx(tenant_id, self._pool) as conn:
            rows: Any = conn.execute("SELECT doc FROM evaluation.loop_c_candidates WHERE (%s::text IS NULL OR target = %s) "
                                     "ORDER BY created_at", (target, target)).fetchall()
        return [CandidateChange.model_validate(r["doc"]) for r in rows]

    def add_adoption(self, a: Adoption) -> None:
        with tenant_tx(a.tenant_id, self._pool) as conn:
            conn.execute("INSERT INTO evaluation.loop_c_adoptions (tenant_id, target, version, candidate_id, adopted_by, "
                         "adopted_at) VALUES (%s,%s,%s,%s,%s,%s)",
                         (a.tenant_id, a.target, a.version, a.candidate_id, a.adopted_by, a.adopted_at))

    def adoptions(self, tenant_id: str, target: str) -> list[Adoption]:
        with tenant_tx(tenant_id, self._pool) as conn:
            rows: Any = conn.execute("SELECT tenant_id, target, version, candidate_id, adopted_by, adopted_at, "
                                     "rolled_back_at FROM evaluation.loop_c_adoptions WHERE target = %s ORDER BY version",
                                     (target,)).fetchall()
        return [Adoption(tenant_id=r["tenant_id"], target=r["target"], version=r["version"],
                         candidate_id=r["candidate_id"], adopted_by=r["adopted_by"],
                         adopted_at=r["adopted_at"].isoformat(),
                         rolled_back_at=r["rolled_back_at"].isoformat() if r["rolled_back_at"] else None) for r in rows]

    def mark_rolled_back(self, tenant_id: str, target: str, version: int, at: str) -> None:
        with tenant_tx(tenant_id, self._pool) as conn:
            conn.execute("UPDATE evaluation.loop_c_adoptions SET rolled_back_at = %s WHERE target = %s AND version = %s",
                         (at, target, version))

    def audit(self, tenant_id: str, candidate_id: str, event: str, actor: str, detail: dict[str, Any]) -> None:
        with tenant_tx(tenant_id, self._pool) as conn:
            conn.execute("INSERT INTO evaluation.loop_c_events (tenant_id, candidate_id, event, actor, detail) "
                         "VALUES (%s,%s,%s,%s,%s)", (tenant_id, candidate_id, event, actor, Jsonb(detail)))

    def audit_log(self, tenant_id: str, candidate_id: str | None = None) -> list[dict[str, Any]]:
        with tenant_tx(tenant_id, self._pool) as conn:
            rows: Any = conn.execute("SELECT tenant_id, candidate_id, event, actor, detail FROM evaluation.loop_c_events "
                                     "WHERE (%s::text IS NULL OR candidate_id = %s) ORDER BY event_id",
                                     (candidate_id, candidate_id)).fetchall()
        return [dict(r) for r in rows]
