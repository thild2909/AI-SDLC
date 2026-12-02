"""Context Engine contracts (docs/03 §11, docs/07 §10 `ContextEngine.assemble`): inputs, ports, package outputs."""
from __future__ import annotations

from enum import StrEnum
from typing import Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field

from msn_ai.core.vocabulary import AgentRole, RiskTier, Trust
from msn_ai.memory.types import MemoryActor

from .profiles import ProfileName, SlotName
from .templates import ContextTemplate


class InstructionDelivery(StrEnum):
    """How the executor adapter receives instructions (docs/03 §7.2 HarnessCapabilities.instructionDelivery)."""

    PER_TURN = "per_turn"
    SESSION_SNAPSHOT = "session_snapshot"
    STARTUP_ADDITIVE = "startup_additive"
    FIRST_USER_PREFIX = "first_user_prefix"
    NOT_DELIVERED = "not_delivered"


Framing = Literal["instruction", "reference", "data"]
Transform = Literal["truncated", "summarized", "digest"]
#: "quarantine": content scored above the injection/jailbreak threshold (core.safety) was KEPT but re-framed as
#: untrusted data with an explicit warning — never silently dropped.
LedgerOp = Literal["truncate", "summarize", "merge", "drop", "dedupe", "neutralize", "quarantine"]


class _M(BaseModel):
    model_config = ConfigDict(extra="forbid")


# ---------------------------------------------------------------- ports (implemented elsewhere)
class MemoryItemProvenance(_M):
    created_by: str | None = None
    agent_run_id: str | None = None
    task_id: str | None = None
    method: str | None = None
    evidence_ids: list[str] = Field(default_factory=list)
    source: str | None = None


class RetrievedMemoryItem(_M):
    """The small slice of a memory recall the Context Engine needs (docs/07 §10 `retrieve`)."""

    memory_id: str
    version: int | None = None
    text: str
    trust: Trust
    score: float
    required: bool = False
    domain: str | None = None
    provenance: MemoryItemProvenance | None = None
    #: freshness inputs for context templates (ISO timestamp / lifecycle status)
    valid_from: str | None = None
    lifecycle_status: str | None = None


class MemoryRecall(_M):
    items: list[RetrievedMemoryItem]
    abstained: bool
    retrieval_id: str | None = None


class MemoryRetriever(Protocol):
    def retrieve(self, *, actor: MemoryActor, task_contract_ref: str, profile_id: str | None, query: str | None,
                 token_budget: int, as_of: str | None) -> MemoryRecall: ...


class CodeSnippet(_M):
    path: str
    start_line: int
    end_line: int
    text: str
    language: str | None = None
    symbol: str | None = None
    version: str | None = None
    score: float | None = None
    required: bool = False


class CodeProvider(Protocol):
    """Symbol-level code snippets (implemented by msn_ai.knowledge code intelligence)."""

    def snippets(self, *, paths: list[str], symbols: list[str], query: str | None, token_budget: int) -> list[CodeSnippet]: ...


class GraphFact(_M):
    text: str
    from_id: str | None = None
    rel: str | None = None
    to_id: str | None = None
    depth: int | None = None
    source: str | None = None


class GraphProvider(Protocol):
    """KG neighbour facts (implemented by msn_ai.knowledge on PostgreSQL)."""

    def neighbors(self, node_id: str, rels: list[str] | None, depth: int) -> list[GraphFact]: ...


class KnowledgeSnippet(_M):
    """One piece of SDLC knowledge (knowledge item version or ingested document chunk) — docs/modules/knowledge.md."""

    #: `ki://<item_id>@v<n>` (knowledge item) or `ks://<source_id>#<ord>` (document chunk)
    ref: str
    text: str
    #: SDLC knowledge domain (business | requirement | product | architecture | design | technical | codebase | data |
    #: testing | security | devops | operational)
    sdlc_domain: str
    #: knowledge base (organization | project | agent | harness | learning)
    kb: str
    title: str | None = None
    version: str | None = None
    score: float = 0.5
    #: approved knowledge items are `approved`; drafts / ingested documents are `internal`
    trust: Trust = Trust.INTERNAL
    required: bool = False
    #: item status (draft | proposed | approved …) — templates may exclude unapproved knowledge
    status: str | None = None
    valid_from: str | None = None


class KnowledgeProvider(Protocol):
    """SDLC knowledge retrieval restricted to the domains the agent role may read (implemented by
    msn_ai.knowledge.kb). `domains` is already the intersection of the template's domains and the role's access."""

    def search(self, *, actor: MemoryActor, role: AgentRole, domains: list[str], query: str,
               token_budget: int) -> list[KnowledgeSnippet]: ...

    def readable_domains(self, *, tenant_id: str, role: AgentRole) -> list[str]: ...


# ---------------------------------------------------------------- inputs
class SourceDoc(_M):
    ref: str
    text: str
    version: str | None = None
    trust: Trust | None = None
    required: bool | None = None
    language: str | None = None


class SkillTriggers(_M):
    keywords: list[str] = Field(default_factory=list)
    paths: list[str] = Field(default_factory=list)


class SkillReference(_M):
    ref: str
    text: str
    version: str | None = None
    #: routing: keyword (whole word, case-insensitive) in the task text, or glob over touched paths
    triggers: SkillTriggers = Field(default_factory=SkillTriggers)


class SkillEntry(_M):
    skill_id: str
    version: str
    #: router entry (≤ max_skill_entry_tokens); references load only when routed (progressive disclosure)
    summary: str
    roles: list[AgentRole] = Field(default_factory=list)
    references: list[SkillReference] = Field(default_factory=list)


class DirectoryRule(_M):
    """Directory-triggered rule/README (OM11): included only when the task touches files under `dir`."""

    dir: str
    ref: str
    text: str
    version: str | None = None
    trust: Trust | None = None
    required: bool | None = None


class ToolResultInput(_M):
    call_id: str
    capability: str
    output: str
    turn: int
    ok: bool | None = None
    trust: Trust | None = None
    #: `evidence://…` pointer to the full output (large outputs are spilled, docs/03 §11)
    evidence_ref: str | None = None
    summary: str | None = None


class AcceptanceItem(_M):
    ac_id: str
    statement: str


class TaskConstraints(_M):
    protected_paths: list[str] = Field(default_factory=list)
    ownership_paths: list[str] = Field(default_factory=list)
    forbidden_actions: list[str] = Field(default_factory=list)


class TaskSpec(_M):
    task_id: str
    goal: str
    acceptance: list[AcceptanceItem]
    non_goals: list[str] = Field(default_factory=list)
    constraints: TaskConstraints | None = None
    risk_tier: RiskTier | None = None
    version: str | None = None


class ContextItem(_M):
    """Pre-built item supplied by the caller (e.g. harness state)."""

    source_ref: str
    slot: SlotName
    text: str
    trust: Trust
    version: str | None = None
    required: bool = False
    score: float | None = None
    language: str | None = None
    truncatable: bool = True
    summary: str | None = None


class AssembleInput(_M):
    actor: MemoryActor
    task_contract_ref: str
    agent_role: AgentRole
    context_profile: ProfileName
    token_budget: int
    adapter_instruction_delivery: InstructionDelivery
    task: TaskSpec
    policy: list[SourceDoc]
    role: list[SourceDoc] = Field(default_factory=list)
    project: list[SourceDoc] = Field(default_factory=list)
    skills: list[SkillEntry] = Field(default_factory=list)
    rules: list[DirectoryRule] = Field(default_factory=list)
    touched_paths: list[str] = Field(default_factory=list)
    symbols: list[str] = Field(default_factory=list)
    graph_seeds: list[str] = Field(default_factory=list)
    tool_results: list[ToolResultInput] = Field(default_factory=list)
    current_turn: int | None = None
    memory_profile_id: str | None = None
    memory_query: str | None = None
    as_of: str | None = None
    extra: list[ContextItem] = Field(default_factory=list)
    #: context template (sources, priorities, budgets, ranking/compression, freshness); None = profile only
    template: ContextTemplate | None = None


# ---------------------------------------------------------------- outputs
class FidelityEntry(_M):
    op: LedgerOp
    slot: str  # SlotName | "provider"
    source_refs: list[str]
    reason: str
    tokens_before: int
    tokens_after: int
    detail: str | None = None


class PackagedItem(_M):
    source_ref: str
    version: str | None
    #: sha256 of the (possibly transformed) unframed content
    content_hash: str
    trust: Trust
    framing: Framing
    tokens: int
    transform: Transform | None
    required: bool
    #: final framed text as it appears in the prompt
    text: str
    #: context-inspection metadata (not part of the digest): template source, original score, reason, item id
    source: str | None = None
    score: float | None = None
    why: str | None = None
    item_id: str | None = None
    #: knowledge base (organization | project | agent | harness | learning) and SDLC domain the item came from
    kb: str | None = None
    sdlc_domain: str | None = None
    #: unframed body (manifest previews are computed from it); never serialised with the package
    body: str | None = Field(default=None, exclude=True)


class ContextSlot(_M):
    slot: SlotName
    static: bool
    budget: int
    tokens: int
    items: list[PackagedItem]


class SlotTelemetry(_M):
    budget: int
    used: int
    items: int
    candidates: int
    dropped: int
    truncated: int


class MemoryTelemetry(_M):
    abstained: bool
    retrieval_id: str | None = None
    items: int


class ContextTelemetry(_M):
    budget: int
    reserve: int
    available: int
    used: int
    static_tokens: int
    dynamic_tokens: int
    per_slot: dict[str, SlotTelemetry]
    memory: MemoryTelemetry | None
    provider_errors: list[str]
    estimator: str


class DroppedCandidate(_M):
    """A candidate that did not make it into the package (context inspection)."""

    source: str
    slot: str
    ref: str
    #: over_budget | source_budget | abstention | stale | duplicate | source_disabled | memory_type_excluded |
    #: max_items | provider_error
    reason: str
    tokens: int = 0
    score: float | None = None
    detail: str | None = None


class ContextPackage(_M):
    package_ref: str
    digest: str
    static_prefix_digest: str
    profile: ProfileName
    agent_role: AgentRole
    task_contract_ref: str
    instruction_delivery: InstructionDelivery
    #: nonce of this package's untrusted-data envelopes (NOT part of the digest)
    nonce: str
    slots: list[ContextSlot]
    fidelity_ledger: list[FidelityEntry]
    tokens: int
    telemetry: ContextTelemetry
    memory_ids: list[str]
    created_at: str
    #: context inspection: dropped candidates with reasons, token budget per template source
    dropped: list[DroppedCandidate] = Field(default_factory=list)
    source_budgets: dict[str, int] = Field(default_factory=dict)


class RenderedPrompt(_M):
    system: str
    #: cacheable prefix delivered inside the first user turn (first_user_prefix adapters)
    prefix: str
    messages: list[dict[str, str]]
    delivery: InstructionDelivery
    cache_breakpoint: Literal["system", "prefix", "none"]
    static_prefix_digest: str
    #: instructions are snapshotted at session start: a new static_prefix_digest requires a new session
    session_snapshot: bool
    #: instructions are appended to the adapter's own system prompt rather than replacing it
    additive: bool
