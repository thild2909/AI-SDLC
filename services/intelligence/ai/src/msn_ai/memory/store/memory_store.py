"""InMemoryMemoryStore — reference implementation of MemoryStore (tests, dev, single-process runs)."""
from __future__ import annotations

import threading

from pydantic import BaseModel

from ..embedding import cosine
from ..errors import MemoryError
from ..ids import ms
from ..text import Bm25Index, tokenize
from .types import (
    CARRY,
    AddEvidence,
    AddLink,
    Audit,
    AuditEntry,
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


def index_text(subject: str, cue: str | None, action: str | None, text: str) -> str:
    """Text that is indexed for lexical search (identical in both stores)."""
    return " ".join([subject, cue or "", action or "", text])


def row_index_text(r: MemoryRow) -> str:
    return index_text(r.subject, r.cue, r.action, r.text)


def matches_filter(r: MemoryRow, f: UnitFilter) -> bool:
    """Shared filter semantics (the Pg store translates the same rules to SQL)."""
    if f.ids is not None and r.memory_id not in f.ids:
        return False
    if f.project is not None:
        if isinstance(f.project, ProjectExact):
            if r.project_id != f.project.project_id:
                return False
        elif r.project_id is not None and r.project_id != f.project.project_id:
            return False
    if f.domains is not None and r.domain not in f.domains:
        return False
    if f.forms is not None and r.form not in f.forms:
        return False
    if f.statuses is not None and r.lifecycle_status not in f.statuses:
        return False
    if f.subjects is not None and r.subject not in f.subjects:
        return False
    if f.classifications is not None and r.classification not in f.classifications:
        return False
    if f.text_contains:
        needle = f.text_contains.lower()
        if needle not in r.subject.lower() and needle not in (r.text or "").lower():
            return False
    if not f.include_forgotten and r.forgotten_at:
        return False
    if f.valid_at is not None:
        at = ms(f.valid_at)
        if ms(r.valid_from) > at:
            return False
        if r.valid_until and not at < ms(r.valid_until):
            return False
    if f.expired_at is not None and not (r.valid_until and ms(r.valid_until) <= ms(f.expired_at)):
        return False
    if f.source_ref is not None:
        src = r.authoritative_source
        if src is None or (src.kind, src.ref) != f.source_ref:
            return False
    if f.task_id is not None and r.provenance.task_id != f.task_id:
        return False
    if f.created_after is not None and not ms(r.created_at) > ms(f.created_after):
        return False
    if f.created_before is not None and not ms(r.created_at) < ms(f.created_before):
        return False
    if f.unused_since is not None and not ms(r.last_used_at or r.created_at) < ms(f.unused_since):
        return False
    return not (f.revalidate_due is not None
                and not (r.revalidate_at and ms(r.revalidate_at) <= ms(f.revalidate_due)))


def sort_rows(rows: list[MemoryRow]) -> list[MemoryRow]:
    """valid_from DESC, memory_id ASC (binary collation)."""
    return sorted(rows, key=lambda r: (-ms(r.valid_from), r.memory_id))


class _TenantData:
    def __init__(self) -> None:
        self.versions: dict[str, list[MemoryRow]] = {}
        self.idem: dict[str, str] = {}
        self.evidence: dict[str, dict[str, EvidenceRow]] = {}
        self.links: dict[tuple[str, str, str], LinkRow] = {}
        self.retrievals: dict[str, RetrievalRecord] = {}
        self.usage: dict[tuple[str, str], UsageRecord] = {}
        self.audit: list[AuditEntry] = []
        self.skills: dict[str, SkillRecord] = {}
        self.jobs: list[JobRecord] = []
        self.profiles: dict[str, ProfileRecord] = {}
        self.bm25 = Bm25Index()
        self.vectors: dict[str, list[float]] = {}

    def current(self, memory_id: str) -> MemoryRow | None:
        v = self.versions.get(memory_id)
        return v[-1] if v else None


def _c[T: BaseModel](m: T) -> T:
    return m.model_copy(deep=True)


class InMemoryMemoryStore:
    def __init__(self) -> None:
        self._tenants: dict[str, _TenantData] = {}
        self._lock = threading.RLock()

    @property
    def kind(self) -> str:
        return "memory"

    def _td(self, tenant_id: str) -> _TenantData:
        d = self._tenants.get(tenant_id)
        if d is None:
            d = self._tenants[tenant_id] = _TenantData()
        return d

    def apply(self, tenant_id: str, ops: list[StoreOp]) -> None:
        with self._lock:
            d = self._td(tenant_id)
            # validate first so the batch is atomic
            pending: dict[str, int] = {}
            for op in ops:
                if isinstance(op, SetFeedback) and (op.retrieval_id, op.memory_id) not in d.usage:
                    raise MemoryError("NOT_FOUND", f"No usage row for {op.retrieval_id}/{op.memory_id}")
                if isinstance(op, SetOutcome) and op.retrieval_id not in d.retrievals:
                    raise MemoryError("NOT_FOUND", f"Unknown retrieval {op.retrieval_id}")
                if isinstance(op, AddEvidence) and any(e.tenant_id != tenant_id for e in op.rows):
                    raise MemoryError("CROSS_TENANT", "evidence tenant mismatch")
                if not isinstance(op, InsertVersion):
                    continue
                if op.row.tenant_id != tenant_id:
                    raise MemoryError("CROSS_TENANT", "row tenant does not match store tenant")
                cur_row = d.current(op.row.memory_id)
                cur = pending.get(op.row.memory_id, cur_row.version if cur_row else None)
                if cur != op.expected_prev_version or op.row.version != (op.expected_prev_version or 0) + 1:
                    raise MemoryError("VERSION_CONFLICT", f"Version conflict on {op.row.memory_id}: expected "
                                                          f"{op.expected_prev_version}, current {cur}")
                if op.expected_prev_version is None and op.row.idempotency_key and op.row.idempotency_key in d.idem:
                    raise MemoryError("VERSION_CONFLICT", f"Idempotency key already used: {op.row.idempotency_key}")
                pending[op.row.memory_id] = op.row.version
            for op in ops:
                self._apply_one(d, op)

    def _recompute_support(self, d: _TenantData, memory_id: str) -> None:
        cur = d.current(memory_id)
        if cur is not None:
            cur.support_count = sum(1 for e in d.evidence.get(memory_id, {}).values() if not e.withdrawn_at)

    def _apply_one(self, d: _TenantData, op: StoreOp) -> None:
        if isinstance(op, InsertVersion):
            row = _c(op.row)
            lst = d.versions.setdefault(row.memory_id, [])
            prev_vec = d.vectors.get(row.memory_id)
            lst.append(row)
            if row.version == 1 and row.idempotency_key:
                d.idem[row.idempotency_key] = row.memory_id
            row.support_count = sum(1 for e in d.evidence.get(row.memory_id, {}).values() if not e.withdrawn_at)
            if row.indexed and not row.forgotten_at:
                d.bm25.add(row.memory_id, tokenize(row_index_text(row)))
                vec = prev_vec if row.embedding == CARRY else row.embedding
                if isinstance(vec, list):
                    d.vectors[row.memory_id] = vec
                else:
                    d.vectors.pop(row.memory_id, None)
            else:
                d.bm25.remove(row.memory_id)
                d.vectors.pop(row.memory_id, None)
            row.embedding = CARRY
        elif isinstance(op, AddEvidence):
            for e in op.rows:
                m = d.evidence.setdefault(e.memory_id, {})
                if e.evidence_id not in m:  # append-only: re-adding never resurrects
                    m[e.evidence_id] = _c(e)
                self._recompute_support(d, e.memory_id)
        elif isinstance(op, WithdrawEvidence):
            for memory_id, m in d.evidence.items():
                if op.memory_ids is not None and memory_id not in op.memory_ids:
                    continue
                ev = m.get(op.evidence_id)
                if ev is not None and not ev.withdrawn_at:
                    ev.withdrawn_at = op.at
                    ev.withdraw_reason = op.reason
                    self._recompute_support(d, memory_id)
        elif isinstance(op, AddLink):
            k = (op.link.from_id, op.link.to_id, op.link.relation.value)
            if k not in d.links:
                d.links[k] = _c(op.link)
        elif isinstance(op, Touch):
            for mid in op.memory_ids:
                c = d.current(mid)
                if c is not None:
                    c.last_used_at = op.at
        elif isinstance(op, HardDelete):
            for mid in op.memory_ids:
                versions = d.versions.get(mid)
                key = versions[0].idempotency_key if versions else None
                if key:
                    d.idem.pop(key, None)
                d.versions.pop(mid, None)
                d.evidence.pop(mid, None)
                for lk in [k for k, link in d.links.items() if mid in (link.from_id, link.to_id)]:
                    del d.links[lk]
                for uk in [k for k, u in d.usage.items() if u.memory_id == mid]:
                    del d.usage[uk]
                d.bm25.remove(mid)
                d.vectors.pop(mid, None)
        elif isinstance(op, Audit):
            d.audit.append(_c(op.entry))
        elif isinstance(op, RecordRetrieval):
            d.retrievals[op.record.retrieval_id] = _c(op.record)
            for u in op.usage:
                d.usage[(u.retrieval_id, u.memory_id)] = _c(u)
        elif isinstance(op, SetFeedback):
            d.usage[(op.retrieval_id, op.memory_id)].feedback = op.signal
        elif isinstance(op, SetOutcome):
            d.retrievals[op.retrieval_id].task_outcome = op.outcome
            for u in d.usage.values():
                if u.retrieval_id == op.retrieval_id:
                    u.task_outcome = op.outcome
        elif isinstance(op, UpsertSkill):
            d.skills[f"{op.skill.skill_id}@{op.skill.version}"] = _c(op.skill)
        elif isinstance(op, RecordJob):
            d.jobs.append(_c(op.job))

    # ------------------------------------------------------------ reads
    def get_current(self, tenant_id: str, memory_id: str) -> MemoryRow | None:
        with self._lock:
            d = self._tenants.get(tenant_id)
            c = d.current(memory_id) if d else None
            return _c(c) if c else None

    def get_version(self, tenant_id: str, memory_id: str, version: int) -> MemoryRow | None:
        with self._lock:
            d = self._tenants.get(tenant_id)
            for r in (d.versions.get(memory_id, []) if d else []):
                if r.version == version:
                    return _c(r)
            return None

    def list_versions(self, tenant_id: str, memory_id: str) -> list[MemoryRow]:
        with self._lock:
            d = self._tenants.get(tenant_id)
            return [_c(r) for r in (d.versions.get(memory_id, []) if d else [])]

    def find_by_idempotency_key(self, tenant_id: str, key: str) -> MemoryRow | None:
        with self._lock:
            d = self._tenants.get(tenant_id)
            mid = d.idem.get(key) if d else None
            c = d.current(mid) if d and mid else None
            return _c(c) if c else None

    def _current_rows(self, tenant_id: str, f: UnitFilter) -> list[MemoryRow]:
        d = self._tenants.get(tenant_id)
        if d is None:
            return []
        out = [c for mid in d.versions if (c := d.current(mid)) is not None and matches_filter(c, f)]
        return sort_rows(out)

    def query(self, tenant_id: str, f: UnitFilter) -> list[MemoryRow]:
        with self._lock:
            rows = self._current_rows(tenant_id, f)
            if f.limit is not None:
                rows = rows[: max(0, f.limit)]
            return [_c(r) for r in rows]

    def search_text(self, tenant_id: str, f: UnitFilter, tokens: list[str], limit: int) -> list[ScoredId]:
        with self._lock:
            d = self._tenants.get(tenant_id)
            if d is None or not tokens:
                return []

            def ok(mid: str) -> bool:
                c = d.current(mid)
                return c is not None and c.indexed and matches_filter(c, f)

            return [ScoredId(h.id, h.score) for h in d.bm25.search(tokens, limit=limit, filter=ok)]

    def search_vector(self, tenant_id: str, f: UnitFilter, vector: list[float], limit: int) -> list[ScoredId]:
        with self._lock:
            d = self._tenants.get(tenant_id)
            if d is None:
                return []
            out: list[ScoredId] = []
            for mid, v in d.vectors.items():
                c = d.current(mid)
                if c is None or not c.indexed or not matches_filter(c, f):
                    continue
                out.append(ScoredId(mid, cosine(vector, v)))
            out.sort(key=lambda s: (-s.score, s.memory_id))
            return out[:limit]

    def list_evidence(self, tenant_id: str, memory_id: str) -> list[EvidenceRow]:
        with self._lock:
            d = self._tenants.get(tenant_id)
            rows = list(d.evidence.get(memory_id, {}).values()) if d else []
            return [_c(e) for e in sorted(rows, key=lambda e: (ms(e.added_at), e.evidence_id))]

    def memories_by_evidence(self, tenant_id: str, evidence_id: str) -> list[str]:
        with self._lock:
            d = self._tenants.get(tenant_id)
            return sorted(mid for mid, m in d.evidence.items() if evidence_id in m) if d else []

    def list_links(self, tenant_id: str, memory_id: str) -> list[LinkRow]:
        with self._lock:
            d = self._tenants.get(tenant_id)
            links = [link for link in d.links.values() if memory_id in (link.from_id, link.to_id)] if d else []
            return [_c(link) for link in sorted(links, key=lambda x: (ms(x.created_at), x.from_id, x.to_id))]

    def get_retrieval(self, tenant_id: str, retrieval_id: str) -> RetrievalRecord | None:
        with self._lock:
            d = self._tenants.get(tenant_id)
            r = d.retrievals.get(retrieval_id) if d else None
            return _c(r) if r else None

    def list_tenants(self) -> list[str]:
        """Tenants that hold memory (maintenance scheduler only)."""
        with self._lock:
            return sorted(self._tenants)

    def list_retrievals(self, tenant_id: str) -> list[RetrievalRecord]:
        with self._lock:
            d = self._tenants.get(tenant_id)
            rs = list(d.retrievals.values()) if d else []
            return [_c(r) for r in sorted(rs, key=lambda r: (ms(r.created_at), r.retrieval_id))]

    def list_usage(self, tenant_id: str, retrieval_id: str | None = None,
                   memory_id: str | None = None) -> list[UsageRecord]:
        with self._lock:
            d = self._tenants.get(tenant_id)
            us = [u for u in (d.usage.values() if d else [])
                  if (retrieval_id is None or u.retrieval_id == retrieval_id)
                  and (memory_id is None or u.memory_id == memory_id)]
            return [_c(u) for u in sorted(us, key=lambda u: (u.retrieval_id, u.rank))]

    def list_audit(self, tenant_id: str) -> list[AuditEntry]:
        with self._lock:
            d = self._tenants.get(tenant_id)
            return [_c(a) for a in (d.audit if d else [])]

    def list_skills(self, tenant_id: str) -> list[SkillRecord]:
        with self._lock:
            own = list(self._tenants[tenant_id].skills.values()) if tenant_id in self._tenants else []
            glob = [] if tenant_id == "global_msn" or "global_msn" not in self._tenants else \
                list(self._tenants["global_msn"].skills.values())
            return [_c(s) for s in [*own, *glob]]

    def last_job(self, tenant_id: str, scope: str, project_id: str | None = None) -> JobRecord | None:
        with self._lock:
            d = self._tenants.get(tenant_id)
            jobs = [j for j in (d.jobs if d else []) if j.scope == scope and j.project_id == project_id and j.finished_at]
            return _c(jobs[-1]) if jobs else None

    def presence(self, tenant_id: str, memory_id: str) -> IndexPresence:
        with self._lock:
            d = self._tenants.get(tenant_id)
            if d is None:
                return IndexPresence(False, False, False, False, False, False)
            return IndexPresence(
                structured=memory_id in d.versions,
                text=d.bm25.has(memory_id),
                vector=memory_id in d.vectors,
                evidence=bool(d.evidence.get(memory_id)),
                links=any(memory_id in (link.from_id, link.to_id) for link in d.links.values()),
                usage=any(u.memory_id == memory_id for u in d.usage.values()),
            )

    def save_profiles(self, tenant_id: str, profiles: list[ProfileRecord]) -> None:
        with self._lock:
            d = self._td(tenant_id)
            for p in profiles:
                d.profiles[f"{p.profile_id}@{p.version}"] = p.model_copy(update={"tenant_id": tenant_id}, deep=True)

    def list_profiles(self, tenant_id: str) -> list[ProfileRecord]:
        with self._lock:
            own = list(self._tenants[tenant_id].profiles.values()) if tenant_id in self._tenants else []
            glob = [] if tenant_id == "global_msn" or "global_msn" not in self._tenants else \
                list(self._tenants["global_msn"].profiles.values())
            return [_c(p) for p in [*own, *glob]]
