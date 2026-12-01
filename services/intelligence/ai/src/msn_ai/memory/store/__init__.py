"""Memory stores: shared contract (types), InMemory reference implementation, PostgreSQL (RLS) implementation."""
from .memory_store import InMemoryMemoryStore, index_text, matches_filter, row_index_text
from .pg_store import DEFAULT_VECTOR_DIMENSION, PgMemoryStore
from .types import (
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
    MemoryStore,
    ProfileRecord,
    ProjectExact,
    ProjectVisible,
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

__all__ = [
    "DEFAULT_VECTOR_DIMENSION", "AddEvidence", "AddLink", "Audit", "AuditEntry", "ChangeInfo", "EvidenceRow",
    "HardDelete", "InMemoryMemoryStore", "IndexPresence", "InsertVersion", "JobRecord", "LinkRow", "MemoryRow",
    "MemoryStore", "PgMemoryStore", "ProfileRecord", "ProjectExact", "ProjectVisible", "RecordJob", "RecordRetrieval",
    "RetrievalRecord", "RetrievalStats", "ScoredId", "SetFeedback", "SetOutcome", "SkillRecord", "StoreOp", "Touch",
    "UnitFilter", "UpsertSkill", "UsageRecord", "WithdrawEvidence", "index_text", "matches_filter", "row_index_text",
]
