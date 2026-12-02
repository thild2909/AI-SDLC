"""PgMemoryStore — PostgreSQL implementation of MemoryStore (docs/08 §7, db/postgres/migrations/0006_memory.sql).

Every call runs inside `msn_ai.core.db.tenant_tx` (sets app.tenant_id + SET LOCAL ROLE aeip_app) so Row Level Security
applies. Lexical search: `simple` tsvector over the shared tokenizer output + ts_rank_cd. Vector search: pgvector cosine
(`<=>`) with the HNSW index. Only CURRENT versions carry embedding/tsv, so indexes never surface history.
"""
from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime
from decimal import Decimal
from enum import Enum
from typing import Any, cast

import psycopg
from psycopg import Connection
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool

from msn_ai.core.db import tenant_tx

from ..errors import MemoryError
from ..ids import parse_iso, to_iso
from ..text import tokenize
from ..types import Provenance, SourceRef
from .memory_store import row_index_text
from .types import (
    CARRY,
    AddEvidence,
    AddLink,
    Audit,
    AuditEntry,
    ChangeInfo,
    EvidenceRow,
    HardDelete,
    IndexPresence,
    InsertVersion,
    JobRecord,
    LinkRow,
    MemoryRow,
    ProfileRecord,
    ProjectExact,
    RecordJob,
    RecordRetrieval,
    RetrievalRecord,
    RetrievalStats,
    ScoredId,
    SetFeedback,
    SetOutcome,
    SkillRecord,
    StoreOp,
    Touch,
    UnitFilter,
    UpsertSkill,
    UsageRecord,
    WithdrawEvidence,
)

DEFAULT_VECTOR_DIMENSION = 256
Row = dict[str, Any]

UNIT_COLS = """memory_id, version, tenant_id, project_id, scope, form, domain, subject, cue, action, kind, content, text,
  authoritative_source, provenance, trust_level, confidence, support_count, lifecycle_status, injection_mode,
  classification, sensitivity, access_roles, valid_from, valid_until, supersedes, superseded_by, retention_policy,
  idempotency_key, forgotten_at, last_used_at, meta, created_at, updated_at,
  (tsv IS NOT NULL OR embedding IS NOT NULL) AS indexed_now"""


_SDLC_DOMAINS = frozenset({"business", "requirement", "product", "architecture", "design", "technical", "codebase",
                           "data", "testing", "security", "devops", "operational"})


def _sdlc_domain(row: Any) -> str | None:
    """SDLC knowledge domain of a memory row (memory.memory_units.sdlc_domain, migration 0050)."""
    content = row.content if isinstance(row.content, dict) else {}
    explicit = content.get("sdlc_domain")
    if isinstance(explicit, str) and explicit in _SDLC_DOMAINS:
        return explicit
    from msn_ai.knowledge.kb.domains import domain_for_memory  # lazy: keeps the memory store import-light

    derived = domain_for_memory(str(_s(row.domain)))
    return derived.value if derived else None


def _s(v: Any) -> Any:
    """Plain str for enums (psycopg would otherwise dump Enum members by name)."""
    if isinstance(v, Enum):
        return str(v.value)
    if isinstance(v, list):
        return [_s(x) for x in v]
    return v


def _dt(iso: str | None) -> datetime | None:
    return parse_iso(iso) if iso else None


def _iso(v: Any) -> str | None:
    if v is None:
        return None
    if isinstance(v, datetime):
        return to_iso(v)
    return to_iso(parse_iso(str(v)))


def _iso_req(v: Any) -> str:
    return _iso(v) or "1970-01-01T00:00:00.000Z"


def _vec(v: list[float]) -> str:
    return "[" + ",".join(repr(float(x)) for x in v) + "]"


def _row_from_db(r: Row) -> MemoryRow:
    meta: dict[str, Any] = r.get("meta") or {}
    conf = r.get("confidence")
    return MemoryRow(
        memory_id=r["memory_id"], version=int(r["version"]), tenant_id=r["tenant_id"], project_id=r.get("project_id"),
        scope=r["scope"], form=r["form"], domain=r["domain"], subject=r["subject"], cue=r.get("cue"),
        action=r.get("action"), kind=r.get("kind"), content=r.get("content"), text=r["text"],
        authoritative_source=SourceRef.model_validate(r["authoritative_source"]) if r.get("authoritative_source") else None,
        provenance=Provenance.model_validate(r["provenance"]), trust_level=r["trust_level"],
        confidence=float(conf) if isinstance(conf, (Decimal, float, int)) else None,
        lifecycle_status=r["lifecycle_status"], injection_mode=r["injection_mode"], classification=r["classification"],
        access_roles=list(r.get("access_roles") or []), valid_from=_iso_req(r["valid_from"]),
        valid_until=_iso(r.get("valid_until")), supersedes=r.get("supersedes"), superseded_by=r.get("superseded_by"),
        retention_policy=r["retention_policy"], created_at=_iso_req(r["created_at"]), updated_at=_iso_req(r["updated_at"]),
        support_count=int(r.get("support_count") or 0), sensitivity=list(r.get("sensitivity") or []),
        flags=list(meta.get("flags") or []), content_hash=str(meta.get("contentHash") or ""),
        idempotency_key=r.get("idempotency_key"), request_hash=meta.get("requestHash"), embedding=CARRY,
        indexed=bool(meta["indexed"]) if "indexed" in meta else bool(r.get("indexed_now")),
        forgotten_at=_iso(r.get("forgotten_at")), last_used_at=_iso(r.get("last_used_at")),
        revalidate_at=meta.get("revalidateAt"), last_validated_at=meta.get("lastValidatedAt"),
        change=ChangeInfo.model_validate(meta.get("change") or {"by": "unknown", "reason": "", "kind": "write"}),
    )


def _where(tenant_id: str, f: UnitFilter, p: list[Any]) -> str:
    """Translate UnitFilter to SQL conditions (mirrors matches_filter)."""
    def add(v: Any) -> str:
        p.append(v)
        return "%s"

    c = [f"tenant_id = {add(tenant_id)}", "is_current"]
    if f.ids is not None:
        c.append(f"memory_id = ANY({add(list(f.ids))}::text[])")
    if f.project is not None:
        if isinstance(f.project, ProjectExact):
            c.append(f"project_id = {add(f.project.project_id)}")
        elif f.project.project_id is None:
            c.append("project_id IS NULL")
        else:
            c.append(f"(project_id IS NULL OR project_id = {add(f.project.project_id)})")
    if f.domains is not None:
        c.append(f"domain = ANY({add(_s(list(f.domains)))}::text[])")
    if f.forms is not None:
        c.append(f"form = ANY({add(_s(list(f.forms)))}::text[])")
    if f.statuses is not None:
        c.append(f"lifecycle_status = ANY({add(_s(list(f.statuses)))}::text[])")
    if f.subjects is not None:
        c.append(f"subject = ANY({add(list(f.subjects))}::text[])")
    if f.classifications is not None:
        c.append(f"classification = ANY({add(_s(list(f.classifications)))}::text[])")
    if f.text_contains:
        pat = "%" + f.text_contains.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        c.append(f"(subject ILIKE {add(pat)} OR text ILIKE {add(pat)})")
    if not f.include_forgotten:
        c.append("forgotten_at IS NULL")
    if f.valid_at is not None:
        a = _dt(f.valid_at)
        c.append(f"valid_from <= {add(a)} AND (valid_until IS NULL OR {add(a)} < valid_until)")
    if f.expired_at is not None:
        c.append(f"valid_until IS NOT NULL AND valid_until <= {add(_dt(f.expired_at))}")
    if f.source_ref is not None:
        c.append(f"authoritative_source->>'kind' = {add(f.source_ref[0])} AND authoritative_source->>'ref' = "
                 f"{add(f.source_ref[1])}")
    if f.task_id is not None:
        c.append(f"provenance->>'task_id' = {add(f.task_id)}")
    if f.created_after is not None:
        c.append(f"created_at > {add(_dt(f.created_after))}")
    if f.created_before is not None:
        c.append(f"created_at < {add(_dt(f.created_before))}")
    if f.unused_since is not None:
        c.append(f"COALESCE(last_used_at, created_at) < {add(_dt(f.unused_since))}")
    if f.revalidate_due is not None:
        c.append(f"(meta->>'revalidateAt') IS NOT NULL AND (meta->>'revalidateAt')::timestamptz <= "
                 f"{add(_dt(f.revalidate_due))}")
    return " AND ".join(c)


class PgMemoryStore:
    def __init__(self, pool: ConnectionPool | None = None, *, dimension: int = DEFAULT_VECTOR_DIMENSION) -> None:
        self._pool = pool
        self.dimension = dimension

    @property
    def kind(self) -> str:
        return "pg"

    @contextmanager
    def _tx(self, tenant_id: str) -> Iterator[Connection[Any]]:
        with tenant_tx(tenant_id, self._pool) as conn:
            yield conn

    @staticmethod
    def _q(conn: Connection[Any], sql: str, params: Any = None) -> list[Row]:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(cast(Any, sql), params)
            return cur.fetchall() if cur.description else []

    # ------------------------------------------------------------ writes
    def apply(self, tenant_id: str, ops: list[StoreOp]) -> None:
        with self._tx(tenant_id) as conn:
            for op in ops:
                self._apply_one(conn, tenant_id, op)

    def _recompute_support(self, conn: Connection[Any], tenant_id: str, memory_ids: list[str]) -> None:
        if not memory_ids:
            return
        self._q(conn, """UPDATE memory.memory_units u SET support_count = (
              SELECT count(*) FROM memory.memory_evidence e
              WHERE e.tenant_id = u.tenant_id AND e.memory_id = u.memory_id AND e.withdrawn_at IS NULL)
            WHERE u.tenant_id = %s AND u.is_current AND u.memory_id = ANY(%s::text[])""", (tenant_id, memory_ids))

    def _insert_version(self, conn: Connection[Any], tenant_id: str, row: MemoryRow, expected_prev: int | None) -> None:
        if row.tenant_id != tenant_id:
            raise MemoryError("CROSS_TENANT", "row tenant does not match store tenant")
        if row.version != (expected_prev or 0) + 1:
            raise MemoryError("VERSION_CONFLICT", f"Version must be {(expected_prev or 0) + 1}")
        if isinstance(row.embedding, list) and len(row.embedding) != self.dimension:
            raise MemoryError("INVALID_INPUT",
                              f"Embedding dimension {len(row.embedding)} != column dimension {self.dimension}")
        if expected_prev is not None:
            r = self._q(conn, """UPDATE memory.memory_units SET is_current = false
                WHERE tenant_id = %s AND memory_id = %s AND version = %s AND is_current RETURNING memory_id""",
                        (tenant_id, row.memory_id, expected_prev))
            if len(r) != 1:
                raise MemoryError("VERSION_CONFLICT",
                                  f"Version conflict on {row.memory_id}: expected current version {expected_prev}")
        index = row.indexed and not row.forgotten_at
        meta: dict[str, Any] = {"flags": row.flags, "contentHash": row.content_hash,
                                "change": row.change.model_dump(), "indexed": row.indexed}
        if row.request_hash:
            meta["requestHash"] = row.request_hash
        if row.revalidate_at:
            meta["revalidateAt"] = row.revalidate_at
        if row.last_validated_at:
            meta["lastValidatedAt"] = row.last_validated_at
        p: list[Any] = []

        def add(v: Any) -> str:
            p.append(v)
            return "%s"

        cols: dict[str, Any] = {
            "memory_id": row.memory_id, "version": row.version, "tenant_id": tenant_id, "project_id": row.project_id,
            "scope": _s(row.scope), "form": _s(row.form), "domain": _s(row.domain), "subject": row.subject,
            "cue": row.cue, "action": row.action, "kind": _s(row.kind) if row.kind else None,
            "content": Jsonb(row.content), "text": row.text,
            "authoritative_source": Jsonb(row.authoritative_source.model_dump(exclude_none=True))
            if row.authoritative_source else None,
            "provenance": Jsonb(row.provenance.model_dump(exclude_none=True)), "trust_level": _s(row.trust_level),
            "confidence": row.confidence, "lifecycle_status": _s(row.lifecycle_status),
            "injection_mode": _s(row.injection_mode), "classification": _s(row.classification),
            "sensitivity": list(row.sensitivity), "access_roles": _s(list(row.access_roles)),
            "valid_from": _dt(row.valid_from), "valid_until": _dt(row.valid_until), "supersedes": row.supersedes,
            "superseded_by": row.superseded_by, "retention_policy": row.retention_policy,
            "idempotency_key": row.idempotency_key, "forgotten_at": _dt(row.forgotten_at),
            "last_used_at": _dt(row.last_used_at), "meta": Jsonb(meta), "created_at": _dt(row.created_at),
            "updated_at": _dt(row.updated_at),
            # SDLC knowledge domain (migration 0050): explicit content.sdlc_domain, else derived from the memory domain
            "sdlc_domain": _sdlc_domain(row),
        }
        names = list(cols)
        values = [add(v) + ("::text[]" if k in ("sensitivity", "access_roles") else "") for k, v in cols.items()]
        emb_expr = "NULL"
        if index:
            if isinstance(row.embedding, list):
                emb_expr = f"{add(_vec(row.embedding))}::vector"
            elif row.embedding == CARRY and expected_prev is not None:
                emb_expr = (f"(SELECT embedding FROM memory.memory_units WHERE tenant_id = {add(tenant_id)} "
                            f"AND memory_id = {add(row.memory_id)} AND version = {add(expected_prev)})")
        tsv_expr = f"to_tsvector('simple', {add(' '.join(tokenize(row_index_text(row))))})" if index else "NULL"
        sql = (f"INSERT INTO memory.memory_units ({', '.join(names)}, embedding, tsv, is_current, support_count) "
               f"VALUES ({', '.join(values)}, {emb_expr}, {tsv_expr}, true, (SELECT count(*) FROM "
               f"memory.memory_evidence e WHERE e.tenant_id = {add(tenant_id)} AND e.memory_id = {add(row.memory_id)} "
               f"AND e.withdrawn_at IS NULL))")
        try:
            with conn.transaction():
                self._q(conn, sql, p)
        except psycopg.errors.UniqueViolation as exc:
            raise MemoryError("VERSION_CONFLICT", f"Version/idempotency conflict on {row.memory_id}") from exc
        # Only the current version participates in the indexes; a non-indexed row purges every version.
        if expected_prev is not None or not index:
            self._q(conn, """UPDATE memory.memory_units SET embedding = NULL, tsv = NULL
                WHERE tenant_id = %s AND memory_id = %s AND (NOT is_current OR %s::boolean)""",
                    (tenant_id, row.memory_id, not index))

    def _apply_one(self, conn: Connection[Any], tenant_id: str, op: StoreOp) -> None:
        q = self._q
        if isinstance(op, InsertVersion):
            self._insert_version(conn, tenant_id, op.row, op.expected_prev_version)
        elif isinstance(op, AddEvidence):
            for e in op.rows:
                if e.tenant_id != tenant_id:
                    raise MemoryError("CROSS_TENANT", "evidence tenant mismatch")
                q(conn, """INSERT INTO memory.memory_evidence (tenant_id, memory_id, evidence_id, source_kind, added_by,
                    added_at) VALUES (%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
                  (tenant_id, e.memory_id, e.evidence_id, e.source_kind, e.added_by, _dt(e.added_at)))
            self._recompute_support(conn, tenant_id, list(dict.fromkeys(e.memory_id for e in op.rows)))
        elif isinstance(op, WithdrawEvidence):
            r = q(conn, """UPDATE memory.memory_evidence SET withdrawn_at = %s, withdraw_reason = %s
                WHERE tenant_id = %s AND evidence_id = %s AND withdrawn_at IS NULL
                  AND (%s::text[] IS NULL OR memory_id = ANY(%s::text[])) RETURNING memory_id""",
                  (_dt(op.at), op.reason, tenant_id, op.evidence_id, op.memory_ids, op.memory_ids))
            self._recompute_support(conn, tenant_id, [x["memory_id"] for x in r])
        elif isinstance(op, AddLink):
            q(conn, """INSERT INTO memory.memory_links (tenant_id, from_id, to_id, relation, created_at)
                VALUES (%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING""",
              (tenant_id, op.link.from_id, op.link.to_id, _s(op.link.relation), _dt(op.link.created_at)))
        elif isinstance(op, Touch):
            q(conn, """UPDATE memory.memory_units SET last_used_at = %s
                WHERE tenant_id = %s AND is_current AND memory_id = ANY(%s::text[])""",
              (_dt(op.at), tenant_id, op.memory_ids))
        elif isinstance(op, HardDelete):
            ids = op.memory_ids
            q(conn, "DELETE FROM memory.memory_units WHERE tenant_id = %s AND memory_id = ANY(%s::text[])", (tenant_id, ids))
            q(conn, "DELETE FROM memory.memory_evidence WHERE tenant_id = %s AND memory_id = ANY(%s::text[])",
              (tenant_id, ids))
            q(conn, """DELETE FROM memory.memory_links WHERE tenant_id = %s
                AND (from_id = ANY(%s::text[]) OR to_id = ANY(%s::text[]))""", (tenant_id, ids, ids))
            q(conn, "DELETE FROM memory.memory_usage WHERE tenant_id = %s AND memory_id = ANY(%s::text[])",
              (tenant_id, ids))
        elif isinstance(op, Audit):
            a = op.entry
            q(conn, """INSERT INTO memory.audit_log (tenant_id, audit_id, action, principal, role, memory_ids, reason,
                detail, at) VALUES (%s,%s,%s,%s,%s,%s::text[],%s,%s,%s)""",
              (tenant_id, a.audit_id, a.action, a.principal, a.role, a.memory_ids, a.reason, Jsonb(a.detail),
               _dt(a.at)))
        elif isinstance(op, RecordRetrieval):
            r2 = op.record
            q(conn, """INSERT INTO memory.retrievals (retrieval_id, tenant_id, project_id, task_id, agent_run_id,
                principal, role, profile_id, query_hash, mode, abstained, conflicts, stats, created_at)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
              (r2.retrieval_id, tenant_id, r2.project_id, r2.task_id, r2.agent_run_id, r2.principal, r2.role,
               r2.profile_id, r2.query_hash, r2.mode, r2.abstained, Jsonb(r2.conflicts), Jsonb(r2.stats.model_dump()),
               _dt(r2.created_at)))
            for u in op.usage:
                q(conn, """INSERT INTO memory.memory_usage (tenant_id, retrieval_id, memory_id, memory_version, mode,
                    rank, score, tokens) VALUES (%s,%s,%s,%s,%s,%s,%s,%s)""",
                  (tenant_id, u.retrieval_id, u.memory_id, u.memory_version, u.mode, u.rank, u.score, u.tokens))
        elif isinstance(op, SetFeedback):
            r3 = q(conn, """UPDATE memory.memory_usage SET feedback = %s
                WHERE tenant_id = %s AND retrieval_id = %s AND memory_id = %s RETURNING memory_id""",
                   (op.signal, tenant_id, op.retrieval_id, op.memory_id))
            if not r3:
                raise MemoryError("NOT_FOUND", f"No usage row for {op.retrieval_id}/{op.memory_id}")
        elif isinstance(op, SetOutcome):
            r4 = q(conn, """UPDATE memory.retrievals SET task_outcome = %s WHERE tenant_id = %s AND retrieval_id = %s
                RETURNING retrieval_id""", (op.outcome, tenant_id, op.retrieval_id))
            if not r4:
                raise MemoryError("NOT_FOUND", f"Unknown retrieval {op.retrieval_id}")
            q(conn, "UPDATE memory.memory_usage SET task_outcome = %s WHERE tenant_id = %s AND retrieval_id = %s",
              (op.outcome, tenant_id, op.retrieval_id))
        elif isinstance(op, UpsertSkill):
            s = op.skill
            q(conn, """INSERT INTO memory.skills_index (tenant_id, skill_id, version, tenant_scope, git_ref, signature,
                description, entry_tokens, health, status, created_at) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                ON CONFLICT (tenant_id, skill_id, version) DO UPDATE SET git_ref = EXCLUDED.git_ref,
                  signature = EXCLUDED.signature, description = EXCLUDED.description,
                  entry_tokens = EXCLUDED.entry_tokens, health = EXCLUDED.health, status = EXCLUDED.status""",
              (tenant_id, s.skill_id, s.version, s.tenant_scope, s.git_ref, s.signature, s.description, s.entry_tokens,
               Jsonb(s.health), s.status, _dt(s.created_at)))
        elif isinstance(op, RecordJob):
            j = op.job
            q(conn, """INSERT INTO memory.consolidation_jobs (tenant_id, job_id, scope, project_id, mode, watermark,
                report, started_at, finished_at) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
              (tenant_id, j.job_id, j.scope, j.project_id, j.mode, _dt(j.watermark), Jsonb(j.report),
               _dt(j.started_at), _dt(j.finished_at)))

    # ------------------------------------------------------------ reads
    def _read(self, tenant_id: str, sql: str, params: Any = None) -> list[Row]:
        with self._tx(tenant_id) as conn:
            return self._q(conn, sql, params)

    def get_current(self, tenant_id: str, memory_id: str) -> MemoryRow | None:
        r = self._read(tenant_id, f"SELECT {UNIT_COLS} FROM memory.memory_units WHERE tenant_id = %s AND memory_id = %s "
                                  "AND is_current", (tenant_id, memory_id))
        return _row_from_db(r[0]) if r else None

    def get_version(self, tenant_id: str, memory_id: str, version: int) -> MemoryRow | None:
        r = self._read(tenant_id, f"SELECT {UNIT_COLS} FROM memory.memory_units WHERE tenant_id = %s AND memory_id = %s "
                                  "AND version = %s", (tenant_id, memory_id, version))
        return _row_from_db(r[0]) if r else None

    def list_versions(self, tenant_id: str, memory_id: str) -> list[MemoryRow]:
        r = self._read(tenant_id, f"SELECT {UNIT_COLS} FROM memory.memory_units WHERE tenant_id = %s AND memory_id = %s "
                                  "ORDER BY version", (tenant_id, memory_id))
        return [_row_from_db(x) for x in r]

    def find_by_idempotency_key(self, tenant_id: str, key: str) -> MemoryRow | None:
        r = self._read(tenant_id, f"""SELECT {UNIT_COLS} FROM memory.memory_units WHERE tenant_id = %s AND is_current
            AND memory_id = (SELECT memory_id FROM memory.memory_units WHERE tenant_id = %s AND version = 1
                             AND idempotency_key = %s)""", (tenant_id, tenant_id, key))
        return _row_from_db(r[0]) if r else None

    def query(self, tenant_id: str, f: UnitFilter) -> list[MemoryRow]:
        p: list[Any] = []
        w = _where(tenant_id, f, p)
        lim = f" LIMIT {max(0, int(f.limit))}" if f.limit is not None else ""
        r = self._read(tenant_id, f"SELECT {UNIT_COLS} FROM memory.memory_units WHERE {w} "
                                  f"ORDER BY valid_from DESC, memory_id COLLATE \"C\" ASC{lim}", p)
        return [_row_from_db(x) for x in r]

    def search_text(self, tenant_id: str, f: UnitFilter, tokens: list[str], limit: int) -> list[ScoredId]:
        safe = list(dict.fromkeys(t for t in tokens if t.isascii() and t.isalnum() and t == t.lower()))
        if not safe:
            return []
        p: list[Any] = []
        w = _where(tenant_id, f, p)
        query = " | ".join(safe)
        r = self._read(tenant_id, f"""SELECT memory_id, ts_rank_cd(tsv, to_tsquery('simple', %s)) AS score
            FROM memory.memory_units WHERE {w} AND tsv IS NOT NULL AND tsv @@ to_tsquery('simple', %s)
            ORDER BY score DESC, memory_id COLLATE "C" ASC LIMIT {max(1, int(limit))}""", [query, *p, query])
        return [ScoredId(x["memory_id"], float(x["score"])) for x in r]

    def search_vector(self, tenant_id: str, f: UnitFilter, vector: list[float], limit: int) -> list[ScoredId]:
        if len(vector) != self.dimension or all(x == 0 for x in vector):
            return []
        p: list[Any] = []
        w = _where(tenant_id, f, p)
        v = _vec(vector)
        r = self._read(tenant_id, f"""SELECT memory_id, 1 - (embedding <=> %s::vector) AS score FROM memory.memory_units
            WHERE {w} AND embedding IS NOT NULL ORDER BY embedding <=> %s::vector, memory_id COLLATE "C" ASC
            LIMIT {max(1, int(limit))}""", [v, *p, v])
        return [ScoredId(x["memory_id"], float(x["score"])) for x in r]

    def list_evidence(self, tenant_id: str, memory_id: str) -> list[EvidenceRow]:
        r = self._read(tenant_id, """SELECT * FROM memory.memory_evidence WHERE tenant_id = %s AND memory_id = %s
            ORDER BY added_at, evidence_id COLLATE "C" """, (tenant_id, memory_id))
        return [EvidenceRow(tenant_id=tenant_id, memory_id=memory_id, evidence_id=e["evidence_id"],
                            source_kind=e["source_kind"], added_by=e.get("added_by"), added_at=_iso_req(e["added_at"]),
                            withdrawn_at=_iso(e.get("withdrawn_at")), withdraw_reason=e.get("withdraw_reason"))
                for e in r]

    def memories_by_evidence(self, tenant_id: str, evidence_id: str) -> list[str]:
        r = self._read(tenant_id, """SELECT memory_id FROM memory.memory_evidence WHERE tenant_id = %s
            AND evidence_id = %s ORDER BY memory_id COLLATE "C" """, (tenant_id, evidence_id))
        return [x["memory_id"] for x in r]

    def list_links(self, tenant_id: str, memory_id: str) -> list[LinkRow]:
        r = self._read(tenant_id, """SELECT * FROM memory.memory_links WHERE tenant_id = %s
            AND (from_id = %s OR to_id = %s) ORDER BY created_at, from_id COLLATE "C", to_id COLLATE "C" """,
                       (tenant_id, memory_id, memory_id))
        return [LinkRow(tenant_id=tenant_id, from_id=x["from_id"], to_id=x["to_id"], relation=x["relation"],
                        created_at=_iso_req(x["created_at"])) for x in r]

    @staticmethod
    def _retrieval(r: Row) -> RetrievalRecord:
        return RetrievalRecord(
            retrieval_id=r["retrieval_id"], tenant_id=r["tenant_id"], project_id=r.get("project_id"),
            task_id=r.get("task_id"), agent_run_id=r.get("agent_run_id"), principal=r["principal"], role=r["role"],
            profile_id=r["profile_id"], query_hash=r.get("query_hash"), mode=r["mode"], abstained=bool(r["abstained"]),
            conflicts=r.get("conflicts"), stats=RetrievalStats.model_validate(r.get("stats") or {}),
            task_outcome=r.get("task_outcome"), created_at=_iso_req(r["created_at"]))

    def get_retrieval(self, tenant_id: str, retrieval_id: str) -> RetrievalRecord | None:
        r = self._read(tenant_id, "SELECT * FROM memory.retrievals WHERE tenant_id = %s AND retrieval_id = %s",
                       (tenant_id, retrieval_id))
        return self._retrieval(r[0]) if r else None

    def list_tenants(self) -> list[str]:
        """Tenants that hold memory (maintenance scheduler only — cross-tenant read via core.db.system_tx)."""
        from msn_ai.core.db import system_tx

        with system_tx(self._pool) as conn:
            rows = conn.execute("SELECT DISTINCT tenant_id FROM memory.memory_units ORDER BY tenant_id").fetchall()
        return [str(r["tenant_id"] if isinstance(r, dict) else r[0]) for r in rows]

    def list_retrievals(self, tenant_id: str) -> list[RetrievalRecord]:
        r = self._read(tenant_id, """SELECT * FROM memory.retrievals WHERE tenant_id = %s
            ORDER BY created_at, retrieval_id COLLATE "C" """, (tenant_id,))
        return [self._retrieval(x) for x in r]

    def list_usage(self, tenant_id: str, retrieval_id: str | None = None,
                   memory_id: str | None = None) -> list[UsageRecord]:
        r = self._read(tenant_id, """SELECT * FROM memory.memory_usage WHERE tenant_id = %s
            AND (%s::text IS NULL OR retrieval_id = %s) AND (%s::text IS NULL OR memory_id = %s)
            ORDER BY retrieval_id COLLATE "C", rank""", (tenant_id, retrieval_id, retrieval_id, memory_id, memory_id))
        return [UsageRecord(tenant_id=tenant_id, retrieval_id=u["retrieval_id"], memory_id=u["memory_id"],
                            memory_version=int(u["memory_version"]), mode=u["mode"], rank=int(u["rank"] or 0),
                            score=float(u["score"] or 0), tokens=int(u["tokens"] or 0), feedback=u.get("feedback"),
                            task_outcome=u.get("task_outcome")) for u in r]

    def list_audit(self, tenant_id: str) -> list[AuditEntry]:
        r = self._read(tenant_id, """SELECT * FROM memory.audit_log WHERE tenant_id = %s
            ORDER BY at, audit_id COLLATE "C" """, (tenant_id,))
        return [AuditEntry(tenant_id=tenant_id, audit_id=a["audit_id"], action=a["action"], principal=a["principal"],
                           role=a.get("role"), memory_ids=list(a.get("memory_ids") or []), reason=a.get("reason"),
                           detail=a.get("detail") or {}, at=_iso_req(a["at"])) for a in r]

    def list_skills(self, tenant_id: str) -> list[SkillRecord]:
        r = self._read(tenant_id, 'SELECT * FROM memory.skills_index ORDER BY created_at, skill_id COLLATE "C"')
        return [SkillRecord(tenant_id=s["tenant_id"], skill_id=s["skill_id"], version=s["version"],
                            tenant_scope=s["tenant_scope"], git_ref=s["git_ref"], signature=s["signature"],
                            description=s["description"], entry_tokens=int(s["entry_tokens"]),
                            health=s.get("health") or {}, status=s["status"], created_at=_iso_req(s["created_at"]))
                for s in r]

    def last_job(self, tenant_id: str, scope: str, project_id: str | None = None) -> JobRecord | None:
        r = self._read(tenant_id, """SELECT * FROM memory.consolidation_jobs WHERE tenant_id = %s AND scope = %s
            AND project_id IS NOT DISTINCT FROM %s AND finished_at IS NOT NULL
            ORDER BY finished_at DESC, job_id COLLATE "C" DESC LIMIT 1""", (tenant_id, scope, project_id))
        if not r:
            return None
        x = r[0]
        return JobRecord(tenant_id=tenant_id, job_id=x["job_id"], scope=x["scope"], project_id=x.get("project_id"),
                         mode=x["mode"], watermark=_iso(x.get("watermark")), report=x.get("report") or {},
                         started_at=_iso_req(x["started_at"]), finished_at=_iso(x.get("finished_at")))

    def presence(self, tenant_id: str, memory_id: str) -> IndexPresence:
        r = self._read(tenant_id, """SELECT
            EXISTS (SELECT 1 FROM memory.memory_units WHERE tenant_id = %(t)s AND memory_id = %(m)s) AS structured,
            EXISTS (SELECT 1 FROM memory.memory_units WHERE tenant_id = %(t)s AND memory_id = %(m)s
                    AND tsv IS NOT NULL) AS text,
            EXISTS (SELECT 1 FROM memory.memory_units WHERE tenant_id = %(t)s AND memory_id = %(m)s
                    AND embedding IS NOT NULL) AS vector,
            EXISTS (SELECT 1 FROM memory.memory_evidence WHERE tenant_id = %(t)s AND memory_id = %(m)s) AS evidence,
            EXISTS (SELECT 1 FROM memory.memory_links WHERE tenant_id = %(t)s
                    AND (from_id = %(m)s OR to_id = %(m)s)) AS links,
            EXISTS (SELECT 1 FROM memory.memory_usage WHERE tenant_id = %(t)s AND memory_id = %(m)s) AS usage""",
                       {"t": tenant_id, "m": memory_id})
        x = r[0] if r else {}
        return IndexPresence(structured=bool(x.get("structured")), text=bool(x.get("text")),
                             vector=bool(x.get("vector")), evidence=bool(x.get("evidence")),
                             links=bool(x.get("links")), usage=bool(x.get("usage")))

    def save_profiles(self, tenant_id: str, profiles: list[ProfileRecord]) -> None:
        with self._tx(tenant_id) as conn:
            for pr in profiles:
                self._q(conn, """INSERT INTO memory.requirement_profiles (tenant_id, profile_id, version, definition,
                    status) VALUES (%s,%s,%s,%s,%s) ON CONFLICT (tenant_id, profile_id, version)
                    DO UPDATE SET definition = EXCLUDED.definition, status = EXCLUDED.status""",
                        (tenant_id, pr.profile_id, pr.version, Jsonb(pr.definition), pr.status))

    def list_profiles(self, tenant_id: str) -> list[ProfileRecord]:
        r = self._read(tenant_id, """SELECT * FROM memory.requirement_profiles
            ORDER BY tenant_id COLLATE "C", profile_id COLLATE "C", version""")
        return [ProfileRecord(tenant_id=x["tenant_id"], profile_id=x["profile_id"], version=int(x["version"]),
                              definition=x["definition"], status=x["status"]) for x in r]
