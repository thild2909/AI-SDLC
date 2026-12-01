"""MemoryStore port (docs/07 §5 stores 2+3, docs/08 §7). Writes are applied as an atomic batch of ops (`apply`), reads
are tenant-scoped. Both implementations (InMemory, Pg) must satisfy tests/memory/test_store_contract.py."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field

from ..types import (
    Classification,
    FeedbackSignal,
    LifecycleStatus,
    MemoryDomain,
    MemoryFields,
    MemoryForm,
    MemoryRelation,
    RetrievalMode,
    TaskOutcome,
)

ChangeKind = Literal["write", "update", "transition", "supersede", "forget", "retire", "revalidate", "decay",
                     "consolidate"]
CARRY: Literal["carry"] = "carry"


class ChangeInfo(BaseModel):
    model_config = ConfigDict(extra="forbid")
    by: str
    reason: str
    kind: ChangeKind


class MemoryRow(MemoryFields):
    """A stored, versioned memory row (latest or historical). Evidence is held in evidence rows."""

    support_count: int = 0
    sensitivity: list[str] = Field(default_factory=list)
    flags: list[str] = Field(default_factory=list)
    content_hash: str = ""
    idempotency_key: str | None = None
    request_hash: str | None = None
    #: "carry" = carry over from the previous version; None = not indexed; list = new vector.
    embedding: list[float] | None | Literal["carry"] = CARRY
    #: Whether the row participates in the text/vector indexes (False after soft forget).
    indexed: bool = True
    forgotten_at: str | None = None
    last_used_at: str | None = None
    revalidate_at: str | None = None
    last_validated_at: str | None = None
    change: ChangeInfo


class EvidenceRow(BaseModel):
    model_config = ConfigDict(extra="forbid")
    tenant_id: str
    memory_id: str
    evidence_id: str
    source_kind: str
    added_by: str | None = None
    added_at: str
    withdrawn_at: str | None = None
    withdraw_reason: str | None = None


class LinkRow(BaseModel):
    model_config = ConfigDict(extra="forbid")
    tenant_id: str
    from_id: str
    to_id: str
    relation: MemoryRelation
    created_at: str


class RetrievalStats(BaseModel):
    model_config = ConfigDict(extra="forbid")
    candidates: int = 0
    eligible: int = 0
    returned: int = 0
    shadow_returned: int = 0
    stale_excluded: int = 0
    conflicts: int = 0
    conflicts_resolved: int = 0
    conflicts_contradicted: int = 0
    isolation_violations: int = 0
    tokens: int = 0
    memory_budget: int = 0
    abstained: bool = False


class RetrievalRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")
    retrieval_id: str
    tenant_id: str
    project_id: str | None = None
    task_id: str | None = None
    agent_run_id: str | None = None
    principal: str
    role: str
    profile_id: str
    query_hash: str | None = None
    mode: RetrievalMode
    abstained: bool
    conflicts: Any = None
    stats: RetrievalStats
    task_outcome: TaskOutcome | None = None
    created_at: str


class UsageRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")
    tenant_id: str
    retrieval_id: str
    memory_id: str
    memory_version: int
    mode: RetrievalMode
    rank: int
    score: float
    tokens: int
    feedback: FeedbackSignal | None = None
    task_outcome: TaskOutcome | None = None


class AuditEntry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    tenant_id: str
    audit_id: str
    action: str
    principal: str
    role: str | None = None
    memory_ids: list[str] = Field(default_factory=list)
    reason: str | None = None
    detail: dict[str, Any] = Field(default_factory=dict)
    at: str


class SkillRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")
    tenant_id: str
    skill_id: str
    version: str
    tenant_scope: str
    git_ref: str
    signature: str
    description: str
    entry_tokens: int
    health: dict[str, Any] = Field(default_factory=dict)
    status: Literal["proposed", "active", "deprecated"]
    created_at: str


class JobRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")
    tenant_id: str
    job_id: str
    scope: str
    project_id: str | None = None
    mode: Literal["incremental", "batch"]
    watermark: str | None = None
    report: dict[str, Any] = Field(default_factory=dict)
    started_at: str
    finished_at: str | None = None


class ProfileRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")
    tenant_id: str
    profile_id: str
    version: int
    definition: Any
    status: Literal["active", "shadow", "deprecated"]


@dataclass(frozen=True)
class ProjectVisible:
    """memory.project_id is NULL or equals `project_id` (None → tenant-level memories only)."""

    project_id: str | None


@dataclass(frozen=True)
class ProjectExact:
    project_id: str


@dataclass
class UnitFilter:
    """Filter over CURRENT versions. None fields do not constrain."""

    ids: list[str] | None = None
    project: ProjectVisible | ProjectExact | None = None
    domains: list[MemoryDomain] | None = None
    forms: list[MemoryForm] | None = None
    statuses: list[LifecycleStatus] | None = None
    subjects: list[str] | None = None
    include_forgotten: bool = False
    #: valid_from ≤ at AND (valid_until IS NULL OR at < valid_until)
    valid_at: str | None = None
    #: valid_until ≤ at
    expired_at: str | None = None
    source_ref: tuple[str, str] | None = None  # (kind, ref)
    task_id: str | None = None
    created_after: str | None = None
    created_before: str | None = None
    #: last_used_at (or created_at when never used) < value
    unused_since: str | None = None
    revalidate_due: str | None = None
    #: classification ∈ list (clearance filtering)
    classifications: list[Classification] | None = None
    #: case-insensitive substring of subject OR text
    text_contains: str | None = None
    limit: int | None = None

    def with_(self, **kw: Any) -> UnitFilter:
        d = {**self.__dict__, **kw}
        return UnitFilter(**d)


# ---------------------------------------------------------------- ops
@dataclass(frozen=True)
class InsertVersion:
    row: MemoryRow
    expected_prev_version: int | None


@dataclass(frozen=True)
class AddEvidence:
    rows: list[EvidenceRow]


@dataclass(frozen=True)
class WithdrawEvidence:
    evidence_id: str
    at: str
    reason: str
    memory_ids: list[str] | None = None


@dataclass(frozen=True)
class AddLink:
    link: LinkRow


@dataclass(frozen=True)
class Touch:
    memory_ids: list[str]
    at: str


@dataclass(frozen=True)
class HardDelete:
    memory_ids: list[str]


@dataclass(frozen=True)
class Audit:
    entry: AuditEntry


@dataclass(frozen=True)
class RecordRetrieval:
    record: RetrievalRecord
    usage: list[UsageRecord] = field(default_factory=list)


@dataclass(frozen=True)
class SetFeedback:
    retrieval_id: str
    memory_id: str
    signal: FeedbackSignal


@dataclass(frozen=True)
class SetOutcome:
    retrieval_id: str
    outcome: TaskOutcome


@dataclass(frozen=True)
class UpsertSkill:
    skill: SkillRecord


@dataclass(frozen=True)
class RecordJob:
    job: JobRecord


StoreOp = (InsertVersion | AddEvidence | WithdrawEvidence | AddLink | Touch | HardDelete | Audit | RecordRetrieval
           | SetFeedback | SetOutcome | UpsertSkill | RecordJob)


@dataclass(frozen=True)
class ScoredId:
    memory_id: str
    score: float


@dataclass(frozen=True)
class IndexPresence:
    structured: bool
    text: bool
    vector: bool
    evidence: bool
    links: bool
    usage: bool

    def where(self) -> list[str]:
        return [k for k, v in self.__dict__.items() if v]


class MemoryStore(Protocol):
    @property
    def kind(self) -> str: ...

    def apply(self, tenant_id: str, ops: list[StoreOp]) -> None:
        """Apply ops atomically for one tenant. Stale expected_prev_version → MemoryError VERSION_CONFLICT."""

    def get_current(self, tenant_id: str, memory_id: str) -> MemoryRow | None: ...
    def get_version(self, tenant_id: str, memory_id: str, version: int) -> MemoryRow | None: ...
    def list_versions(self, tenant_id: str, memory_id: str) -> list[MemoryRow]: ...
    def find_by_idempotency_key(self, tenant_id: str, key: str) -> MemoryRow | None: ...
    def query(self, tenant_id: str, f: UnitFilter) -> list[MemoryRow]: ...

    def search_text(self, tenant_id: str, f: UnitFilter, tokens: list[str], limit: int) -> list[ScoredId]:
        """Lexical search (in-process BM25 / PG tsvector) over current, indexed rows matching the filter."""

    def search_vector(self, tenant_id: str, f: UnitFilter, vector: list[float], limit: int) -> list[ScoredId]:
        """Cosine similarity search (in-process / pgvector) over current, indexed rows matching the filter."""

    def list_evidence(self, tenant_id: str, memory_id: str) -> list[EvidenceRow]: ...
    def memories_by_evidence(self, tenant_id: str, evidence_id: str) -> list[str]: ...
    def list_links(self, tenant_id: str, memory_id: str) -> list[LinkRow]: ...
    def get_retrieval(self, tenant_id: str, retrieval_id: str) -> RetrievalRecord | None: ...
    def list_retrievals(self, tenant_id: str) -> list[RetrievalRecord]: ...
    def list_usage(self, tenant_id: str, retrieval_id: str | None = None,
                   memory_id: str | None = None) -> list[UsageRecord]: ...
    def list_audit(self, tenant_id: str) -> list[AuditEntry]: ...
    def list_skills(self, tenant_id: str) -> list[SkillRecord]: ...
    def last_job(self, tenant_id: str, scope: str, project_id: str | None = None) -> JobRecord | None: ...

    def presence(self, tenant_id: str, memory_id: str) -> IndexPresence:
        """Where does any trace of the memory still exist? (forgetting-correctness check)"""

    def save_profiles(self, tenant_id: str, profiles: list[ProfileRecord]) -> None: ...
    def list_profiles(self, tenant_id: str) -> list[ProfileRecord]: ...
