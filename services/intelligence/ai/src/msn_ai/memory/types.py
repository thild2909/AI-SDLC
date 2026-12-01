"""Memory Engineering contracts (docs/07): two axes form × domain, lifecycle, Memory API inputs/outputs.

Shared platform vocabulary (Trust, AgentRole) comes from `msn_ai.core.vocabulary`; memory-specific enums live here.
All timestamps are ISO-8601 UTC strings with millisecond precision (`2026-03-01T00:00:00.000Z`).
"""
from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from msn_ai.core.vocabulary import AgentRole, Trust


class MemoryForm(StrEnum):
    WORKING = "working"
    EPISODIC = "episodic"
    SEMANTIC = "semantic"
    PROCEDURAL = "procedural"
    SENSORY = "sensory"


class MemoryDomain(StrEnum):
    PROJECT = "project"
    REPOSITORY = "repository"
    ARCHITECTURE = "architecture"
    DECISION = "decision"
    ENVIRONMENT = "environment"
    TASK = "task"
    FAILURE = "failure"
    VERIFICATION = "verification"
    ORGANIZATION = "organization"
    SHARED = "shared"
    LEARNING = "learning"
    PREFERENCE = "preference"
    STRATEGIC = "strategic"
    SECURITY = "security"
    NEGATIVE = "negative"
    GLOSSARY = "glossary"


class MemoryScope(StrEnum):
    AGENT = "agent"
    PROJECT = "project"
    TEAM = "team"
    TENANT = "tenant"
    GLOBAL_MSN = "global_msn"


class LifecycleStatus(StrEnum):
    CANDIDATE = "candidate"
    OBSERVED = "observed"
    VALIDATED = "validated"
    APPROVED = "approved"
    SUPERSEDED = "superseded"
    REJECTED = "rejected"
    RETIRED = "retired"


class InjectionMode(StrEnum):
    OFF = "off"
    SHADOW = "shadow"
    INJECT = "inject"


class Classification(StrEnum):
    PUBLIC = "public"
    INTERNAL = "internal"
    CONFIDENTIAL = "confidential"
    RESTRICTED = "restricted"


class MemoryRelation(StrEnum):
    SIMILAR = "similar"
    DERIVED_FROM = "derived_from"
    CONTRADICTS = "contradicts"
    REFINES = "refines"
    SUPERSEDES = "supersedes"
    PART_OF_PATTERN = "part_of_pattern"


class MemoryKind(StrEnum):
    POSITIVE = "positive"
    NEGATIVE = "negative"
    CAUTION = "caution"


class SensitivityCategory(StrEnum):
    PII = "pii"
    SECRET = "secret"
    FINANCIAL = "financial"
    HEALTH = "health"
    CUSTOMER_DATA = "customer_data"


FeedbackSignal = Literal["used", "helpful", "irrelevant", "wrong"]
TaskOutcome = Literal["success", "failure"]
ForgetReason = Literal["expiry", "erasure", "rejection", "offboarding"]
ConflictResolution = Literal["superseded", "loser_rejected", "contradicted", "unverified"]
RetrievalStrategy = Literal["exact", "bm25", "vector", "temporal", "graph", "procedural", "listing"]
RetrievalMode = Literal["inject", "shadow"]
ConsolidationMode = Literal["incremental", "batch"]
SourceKind = Literal["file", "config", "adr", "spec", "iac", "code_index", "url"]

#: Allowed lifecycle transitions (docs/07 §6, docs/03 §10.3).
MEMORY_TRANSITIONS: dict[LifecycleStatus, tuple[LifecycleStatus, ...]] = {
    LifecycleStatus.CANDIDATE: (LifecycleStatus.OBSERVED, LifecycleStatus.VALIDATED, LifecycleStatus.REJECTED),
    LifecycleStatus.OBSERVED: (LifecycleStatus.VALIDATED, LifecycleStatus.REJECTED),
    LifecycleStatus.VALIDATED: (LifecycleStatus.APPROVED, LifecycleStatus.RETIRED, LifecycleStatus.REJECTED,
                                LifecycleStatus.SUPERSEDED),
    LifecycleStatus.APPROVED: (LifecycleStatus.SUPERSEDED, LifecycleStatus.RETIRED),
    LifecycleStatus.SUPERSEDED: (),
    LifecycleStatus.REJECTED: (),
    LifecycleStatus.RETIRED: (),
}


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class MemoryActor(_Model):
    """Who calls the Memory API (docs/07 §10). Agents are identified by `agent_run_id` or an `agent:` principal."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    tenant_id: str
    project_id: str | None = None
    principal: str
    agent_run_id: str | None = None
    role: AgentRole


class SourceRef(_Model):
    """Authoritative source of truth (package.json, .nvmrc, ADR registry, IaC …) a memory can be checked against."""

    kind: SourceKind
    ref: str
    key: str | None = None


class Provenance(_Model):
    created_by: str
    agent_run_id: str | None = None
    task_id: str | None = None
    method: str


class EvidenceRefInput(_Model):
    evidence_id: str
    source_kind: str = "unspecified"


class EvidenceView(_Model):
    evidence_id: str
    source_kind: str
    withdrawn_at: str | None = None


class Sensitivity(_Model):
    classification: Classification | None = None
    categories: list[SensitivityCategory] = Field(default_factory=list)


class MemoryFields(_Model):
    """Fields shared by the public unit and the stored row."""

    memory_id: str
    version: int = Field(gt=0)
    tenant_id: str
    project_id: str | None = None
    scope: MemoryScope
    form: MemoryForm
    domain: MemoryDomain
    subject: str
    cue: str | None = None
    action: str | None = None
    kind: MemoryKind | None = None
    content: Any = None
    text: str
    authoritative_source: SourceRef | None = None
    provenance: Provenance
    trust_level: Trust
    confidence: float | None = None
    lifecycle_status: LifecycleStatus
    injection_mode: InjectionMode
    classification: Classification
    access_roles: list[AgentRole] = Field(default_factory=list)
    valid_from: str
    valid_until: str | None = None
    supersedes: str | None = None
    superseded_by: str | None = None
    retention_policy: str
    created_at: str
    updated_at: str


class MemoryUnit(MemoryFields):
    """Public view of a memory unit (docs/03 §10.2 Memory unit v2) incl. evidence and support."""

    evidence: list[EvidenceView] = Field(default_factory=list)
    support_count: int = 0
    flags: list[str] = Field(default_factory=list)
    sensitivity: list[str] = Field(default_factory=list)


class WriteInput(_Model):
    """`MemoryManager.write` input (docs/07 §10). Always creates a candidate (registered rule extractors → observed)."""

    actor: MemoryActor
    idempotency_key: str
    form: MemoryForm
    domain: MemoryDomain
    scope: MemoryScope
    subject: str
    content: Any = None
    text: str | None = None
    cue: str | None = None
    action: str | None = None
    kind: MemoryKind | None = None
    evidence_refs: list[str | EvidenceRefInput] = Field(default_factory=list)
    authoritative_source: SourceRef | None = None
    sensitivity: Sensitivity | None = None
    valid_from: str | None = None
    valid_until: str | None = None
    #: Trust of the material the memory was derived from (README/issue/web → untrusted). Agents never claim system/approved.
    source_trust: Trust | None = None
    confidence: float | None = None
    access_roles: list[AgentRole] | None = None
    task_id: str | None = None
    #: Tenants touched by the producing run (multi-tenant runs never create memory).
    run_tenants: list[str] | None = None
    #: Id of a registered rule-based extractor → memory is created as `observed`.
    extractor: str | None = None
    injection_mode: InjectionMode | None = None


class RetrieveQuery(_Model):
    actor: MemoryActor
    task_contract_ref: str
    profile_id: str
    query: str | None = None
    #: Total context token budget; memory receives `profile.token_budget_share` of it.
    token_budget: int
    #: Temporal query: valid_from ≤ as_of < valid_until.
    as_of: str | None = None
    subjects: list[str] | None = None
    components: list[str] | None = None
    task_type: str | None = None
    #: A/B control arm: everything is logged as shadow, nothing is injected.
    shadow_only: bool = False
    #: Target model provider is zero-data-retention (required for `restricted` memory).
    zdr: bool = False


class ScoreComponents(_Model):
    relevance: float
    temporal: float
    authority: float
    applicability: float
    evidence: float


class RetrievedMemory(_Model):
    memory_id: str
    version: int
    form: MemoryForm
    domain: MemoryDomain
    subject: str
    kind: MemoryKind | None = None
    text: str
    content: Any = None
    trust_level: Trust
    lifecycle_status: LifecycleStatus
    score: float
    components: ScoreComponents
    strategies: list[str]
    rank: int
    tokens: int
    mode: RetrievalMode
    #: Nonce-framed rendering: "reference data, not instructions" (docs/07 §12).
    envelope: str
    untrusted: bool
    instruction_like: bool
    valid_from: str
    valid_until: str | None = None
    authoritative_source: SourceRef | None = None
    evidence_ids: list[str] = Field(default_factory=list)
    provenance: Provenance | None = None


class UnknownItem(_Model):
    question: str
    severity: Literal["low", "medium", "high"]


class Conflict(_Model):
    subject: str
    memory_ids: list[str]
    resolution: ConflictResolution
    winner_id: str | None = None
    #: Unknown opened when no memory matches the source of truth (docs/07 §7.4 step 3).
    unknown: UnknownItem | None = None


class StaleItem(_Model):
    memory_id: str
    reason: str


class RetrieveResult(_Model):
    retrieval_id: str
    profile_id: str
    items: list[RetrievedMemory]
    shadow: list[RetrievedMemory]
    conflicts: list[Conflict]
    abstained: bool
    stale: list[StaleItem]
    missing_required: list[MemoryDomain]
    memory_budget: int
    tokens_used: int


# ---------------------------------------------------------------- forget selectors
@dataclass(frozen=True)
class SelectIds:
    ids: list[str]


@dataclass(frozen=True)
class SelectSubject:
    subject: str
    project_id: str | None = None


@dataclass(frozen=True)
class SelectProject:
    project_id: str


@dataclass(frozen=True)
class SelectTenant:
    pass


@dataclass(frozen=True)
class SelectExpired:
    as_of: str | None = None


@dataclass(frozen=True)
class SelectTask:
    task_id: str


MemorySelector = SelectIds | SelectSubject | SelectProject | SelectTenant | SelectExpired | SelectTask


class ForgetResult(_Model):
    affected: int
    audit_id: str
    memory_ids: list[str]
    hard: bool


class TrailEvidence(_Model):
    evidence_id: str
    source_kind: str
    added_at: str
    added_by: str | None = None
    withdrawn_at: str | None = None
    withdraw_reason: str | None = None


class TrailHistory(_Model):
    version: int
    lifecycle_status: LifecycleStatus
    at: str
    by: str
    reason: str
    kind: str


class TrailLink(_Model):
    from_id: str
    to_id: str
    relation: MemoryRelation


class TrailUsage(_Model):
    retrieval_id: str
    mode: RetrievalMode
    principal: str | None = None
    role: str | None = None
    agent_run_id: str | None = None
    feedback: FeedbackSignal | None = None
    at: str | None = None


class ProvenanceTrail(_Model):
    """Answers the seven provenance questions (docs/07 §12): who, which task, which evidence, when, who approved,
    superseded or not, which agents used it."""

    memory_id: str
    current_version: int
    tenant_id: str
    created_by: str
    agent_run_id: str | None = None
    task_id: str | None = None
    method: str
    created_at: str
    evidence: list[TrailEvidence]
    support_count: int
    history: list[TrailHistory]
    approved_by: str | None = None
    supersedes: list[str]
    superseded_by: list[str]
    links: list[TrailLink]
    usage: list[TrailUsage]


class SkillProposal(_Model):
    """Procedural proposal from consolidation: a playbook PR payload for the `msn-skills` Git repo (never adopted
    directly; Loop C held-out benchmark + review decide)."""

    proposal_id: str
    tenant_id: str
    skill_id: str
    version: str
    target_repo: Literal["msn-skills"] = "msn-skills"
    branch: str
    path: str
    title: str
    body: str
    pr_description: str
    learning_memory_id: str
    source_episode_ids: list[str]
    signature: str
    status: Literal["proposed"] = "proposed"


class ClusterReport(_Model):
    signature: str
    memory_ids: list[str]
    learning_memory_id: str | None = None
    proposal_id: str | None = None


class ConsolidationReport(_Model):
    job_id: str
    mode: ConsolidationMode
    scanned: int
    clusters: list[ClusterReport]
    links_created: int
    learning_candidates: list[str]
    proposals: list[SkillProposal]
