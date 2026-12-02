from google.protobuf import struct_pb2 as _struct_pb2
from msn.common.v1 import common_pb2 as _common_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class AssessRiskRequest(_message.Message):
    __slots__ = ("scope", "title", "description", "touched_paths", "human_override")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_FIELD_NUMBER: _ClassVar[int]
    TOUCHED_PATHS_FIELD_NUMBER: _ClassVar[int]
    HUMAN_OVERRIDE_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    title: str
    description: str
    touched_paths: _containers.RepeatedScalarFieldContainer[str]
    human_override: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., title: _Optional[str] = ..., description: _Optional[str] = ..., touched_paths: _Optional[_Iterable[str]] = ..., human_override: _Optional[str] = ...) -> None: ...

class RiskAssessment(_message.Message):
    __slots__ = ("tier", "decided_by", "reasons", "max_autonomy")
    TIER_FIELD_NUMBER: _ClassVar[int]
    DECIDED_BY_FIELD_NUMBER: _ClassVar[int]
    REASONS_FIELD_NUMBER: _ClassVar[int]
    MAX_AUTONOMY_FIELD_NUMBER: _ClassVar[int]
    tier: _common_pb2.RiskTier
    decided_by: _common_pb2.DecidedBy
    reasons: _containers.RepeatedScalarFieldContainer[str]
    max_autonomy: _common_pb2.AutonomyLevel
    def __init__(self, tier: _Optional[_Union[_common_pb2.RiskTier, str]] = ..., decided_by: _Optional[_Union[_common_pb2.DecidedBy, str]] = ..., reasons: _Optional[_Iterable[str]] = ..., max_autonomy: _Optional[_Union[_common_pb2.AutonomyLevel, str]] = ...) -> None: ...

class ClarifyRequest(_message.Message):
    __slots__ = ("scope", "work_item_id", "request", "answered", "tier")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    REQUEST_FIELD_NUMBER: _ClassVar[int]
    ANSWERED_FIELD_NUMBER: _ClassVar[int]
    TIER_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    work_item_id: str
    request: str
    answered: _containers.RepeatedCompositeFieldContainer[QA]
    tier: _common_pb2.RiskTier
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., work_item_id: _Optional[str] = ..., request: _Optional[str] = ..., answered: _Optional[_Iterable[_Union[QA, _Mapping]]] = ..., tier: _Optional[_Union[_common_pb2.RiskTier, str]] = ...) -> None: ...

class QA(_message.Message):
    __slots__ = ("question_id", "question", "answer")
    QUESTION_ID_FIELD_NUMBER: _ClassVar[int]
    QUESTION_FIELD_NUMBER: _ClassVar[int]
    ANSWER_FIELD_NUMBER: _ClassVar[int]
    question_id: str
    question: str
    answer: str
    def __init__(self, question_id: _Optional[str] = ..., question: _Optional[str] = ..., answer: _Optional[str] = ...) -> None: ...

class Question(_message.Message):
    __slots__ = ("question_id", "text", "options", "recommended", "dimension", "blocking")
    QUESTION_ID_FIELD_NUMBER: _ClassVar[int]
    TEXT_FIELD_NUMBER: _ClassVar[int]
    OPTIONS_FIELD_NUMBER: _ClassVar[int]
    RECOMMENDED_FIELD_NUMBER: _ClassVar[int]
    DIMENSION_FIELD_NUMBER: _ClassVar[int]
    BLOCKING_FIELD_NUMBER: _ClassVar[int]
    question_id: str
    text: str
    options: _containers.RepeatedScalarFieldContainer[str]
    recommended: str
    dimension: str
    blocking: bool
    def __init__(self, question_id: _Optional[str] = ..., text: _Optional[str] = ..., options: _Optional[_Iterable[str]] = ..., recommended: _Optional[str] = ..., dimension: _Optional[str] = ..., blocking: _Optional[bool] = ...) -> None: ...

class ClarifyResponse(_message.Message):
    __slots__ = ("ambiguity_score", "threshold", "questions", "ready_for_spec")
    AMBIGUITY_SCORE_FIELD_NUMBER: _ClassVar[int]
    THRESHOLD_FIELD_NUMBER: _ClassVar[int]
    QUESTIONS_FIELD_NUMBER: _ClassVar[int]
    READY_FOR_SPEC_FIELD_NUMBER: _ClassVar[int]
    ambiguity_score: float
    threshold: float
    questions: _containers.RepeatedCompositeFieldContainer[Question]
    ready_for_spec: bool
    def __init__(self, ambiguity_score: _Optional[float] = ..., threshold: _Optional[float] = ..., questions: _Optional[_Iterable[_Union[Question, _Mapping]]] = ..., ready_for_spec: _Optional[bool] = ...) -> None: ...

class DraftSpecRequest(_message.Message):
    __slots__ = ("scope", "work_item_id", "request", "answered", "tier")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    REQUEST_FIELD_NUMBER: _ClassVar[int]
    ANSWERED_FIELD_NUMBER: _ClassVar[int]
    TIER_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    work_item_id: str
    request: str
    answered: _containers.RepeatedCompositeFieldContainer[QA]
    tier: _common_pb2.RiskTier
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., work_item_id: _Optional[str] = ..., request: _Optional[str] = ..., answered: _Optional[_Iterable[_Union[QA, _Mapping]]] = ..., tier: _Optional[_Union[_common_pb2.RiskTier, str]] = ...) -> None: ...

class SpecDraft(_message.Message):
    __slots__ = ("goal", "non_goals", "behaviors_ears", "rules", "acceptance", "open_questions", "constraints")
    GOAL_FIELD_NUMBER: _ClassVar[int]
    NON_GOALS_FIELD_NUMBER: _ClassVar[int]
    BEHAVIORS_EARS_FIELD_NUMBER: _ClassVar[int]
    RULES_FIELD_NUMBER: _ClassVar[int]
    ACCEPTANCE_FIELD_NUMBER: _ClassVar[int]
    OPEN_QUESTIONS_FIELD_NUMBER: _ClassVar[int]
    CONSTRAINTS_FIELD_NUMBER: _ClassVar[int]
    goal: str
    non_goals: _containers.RepeatedScalarFieldContainer[str]
    behaviors_ears: _containers.RepeatedScalarFieldContainer[str]
    rules: _containers.RepeatedScalarFieldContainer[str]
    acceptance: _containers.RepeatedCompositeFieldContainer[_common_pb2.AcceptanceCriterion]
    open_questions: _containers.RepeatedCompositeFieldContainer[Question]
    constraints: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, goal: _Optional[str] = ..., non_goals: _Optional[_Iterable[str]] = ..., behaviors_ears: _Optional[_Iterable[str]] = ..., rules: _Optional[_Iterable[str]] = ..., acceptance: _Optional[_Iterable[_Union[_common_pb2.AcceptanceCriterion, _Mapping]]] = ..., open_questions: _Optional[_Iterable[_Union[Question, _Mapping]]] = ..., constraints: _Optional[_Iterable[str]] = ...) -> None: ...

class PlanWorkRequest(_message.Message):
    __slots__ = ("scope", "work_item_id", "spec_id", "spec_version", "spec", "tier")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    SPEC_ID_FIELD_NUMBER: _ClassVar[int]
    SPEC_VERSION_FIELD_NUMBER: _ClassVar[int]
    SPEC_FIELD_NUMBER: _ClassVar[int]
    TIER_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    work_item_id: str
    spec_id: str
    spec_version: int
    spec: SpecDraft
    tier: _common_pb2.RiskTier
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., work_item_id: _Optional[str] = ..., spec_id: _Optional[str] = ..., spec_version: _Optional[int] = ..., spec: _Optional[_Union[SpecDraft, _Mapping]] = ..., tier: _Optional[_Union[_common_pb2.RiskTier, str]] = ...) -> None: ...

class PlannedTask(_message.Message):
    __slots__ = ("id", "role", "title", "depends_on", "side_effect_class", "acceptance_refs", "ownership_paths", "output_contract", "budget")
    ID_FIELD_NUMBER: _ClassVar[int]
    ROLE_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    DEPENDS_ON_FIELD_NUMBER: _ClassVar[int]
    SIDE_EFFECT_CLASS_FIELD_NUMBER: _ClassVar[int]
    ACCEPTANCE_REFS_FIELD_NUMBER: _ClassVar[int]
    OWNERSHIP_PATHS_FIELD_NUMBER: _ClassVar[int]
    OUTPUT_CONTRACT_FIELD_NUMBER: _ClassVar[int]
    BUDGET_FIELD_NUMBER: _ClassVar[int]
    id: str
    role: _common_pb2.AgentRole
    title: str
    depends_on: _containers.RepeatedScalarFieldContainer[str]
    side_effect_class: _common_pb2.SideEffectClass
    acceptance_refs: _containers.RepeatedScalarFieldContainer[str]
    ownership_paths: _containers.RepeatedScalarFieldContainer[str]
    output_contract: str
    budget: _common_pb2.Budget
    def __init__(self, id: _Optional[str] = ..., role: _Optional[_Union[_common_pb2.AgentRole, str]] = ..., title: _Optional[str] = ..., depends_on: _Optional[_Iterable[str]] = ..., side_effect_class: _Optional[_Union[_common_pb2.SideEffectClass, str]] = ..., acceptance_refs: _Optional[_Iterable[str]] = ..., ownership_paths: _Optional[_Iterable[str]] = ..., output_contract: _Optional[str] = ..., budget: _Optional[_Union[_common_pb2.Budget, _Mapping]] = ...) -> None: ...

class WorkPlan(_message.Message):
    __slots__ = ("tasks", "consensus_required", "consensus_notes", "plan_hash")
    TASKS_FIELD_NUMBER: _ClassVar[int]
    CONSENSUS_REQUIRED_FIELD_NUMBER: _ClassVar[int]
    CONSENSUS_NOTES_FIELD_NUMBER: _ClassVar[int]
    PLAN_HASH_FIELD_NUMBER: _ClassVar[int]
    tasks: _containers.RepeatedCompositeFieldContainer[PlannedTask]
    consensus_required: bool
    consensus_notes: _containers.RepeatedScalarFieldContainer[str]
    plan_hash: str
    def __init__(self, tasks: _Optional[_Iterable[_Union[PlannedTask, _Mapping]]] = ..., consensus_required: _Optional[bool] = ..., consensus_notes: _Optional[_Iterable[str]] = ..., plan_hash: _Optional[str] = ...) -> None: ...

class ReplaySpecRequest(_message.Message):
    __slots__ = ("scope", "spec")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    SPEC_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    spec: SpecDraft
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., spec: _Optional[_Union[SpecDraft, _Mapping]] = ...) -> None: ...

class ReplayResult(_message.Message):
    __slots__ = ("score", "gaps")
    SCORE_FIELD_NUMBER: _ClassVar[int]
    GAPS_FIELD_NUMBER: _ClassVar[int]
    score: float
    gaps: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, score: _Optional[float] = ..., gaps: _Optional[_Iterable[str]] = ...) -> None: ...

class RunGraphRequest(_message.Message):
    __slots__ = ("scope", "work_item_id", "plan", "spec_id", "spec_version", "acceptance", "repo_ref", "base_commit")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    PLAN_FIELD_NUMBER: _ClassVar[int]
    SPEC_ID_FIELD_NUMBER: _ClassVar[int]
    SPEC_VERSION_FIELD_NUMBER: _ClassVar[int]
    ACCEPTANCE_FIELD_NUMBER: _ClassVar[int]
    REPO_REF_FIELD_NUMBER: _ClassVar[int]
    BASE_COMMIT_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    work_item_id: str
    plan: WorkPlan
    spec_id: str
    spec_version: int
    acceptance: _containers.RepeatedCompositeFieldContainer[_common_pb2.AcceptanceCriterion]
    repo_ref: str
    base_commit: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., work_item_id: _Optional[str] = ..., plan: _Optional[_Union[WorkPlan, _Mapping]] = ..., spec_id: _Optional[str] = ..., spec_version: _Optional[int] = ..., acceptance: _Optional[_Iterable[_Union[_common_pb2.AcceptanceCriterion, _Mapping]]] = ..., repo_ref: _Optional[str] = ..., base_commit: _Optional[str] = ...) -> None: ...

class GraphRunRef(_message.Message):
    __slots__ = ("tenant_id", "thread_id")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    THREAD_ID_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    thread_id: str
    def __init__(self, tenant_id: _Optional[str] = ..., thread_id: _Optional[str] = ...) -> None: ...

class ResumeGraphRequest(_message.Message):
    __slots__ = ("ref", "input")
    REF_FIELD_NUMBER: _ClassVar[int]
    INPUT_FIELD_NUMBER: _ClassVar[int]
    ref: GraphRunRef
    input: _struct_pb2.Struct
    def __init__(self, ref: _Optional[_Union[GraphRunRef, _Mapping]] = ..., input: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ...) -> None: ...

class GraphNodeResult(_message.Message):
    __slots__ = ("task_id", "status", "outcome", "evidence_ids", "session_id", "inbox_item_id", "input_kind", "head_commit", "diff_ref")
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    OUTCOME_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_IDS_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    INBOX_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    INPUT_KIND_FIELD_NUMBER: _ClassVar[int]
    HEAD_COMMIT_FIELD_NUMBER: _ClassVar[int]
    DIFF_REF_FIELD_NUMBER: _ClassVar[int]
    task_id: str
    status: str
    outcome: str
    evidence_ids: _containers.RepeatedScalarFieldContainer[str]
    session_id: str
    inbox_item_id: str
    input_kind: str
    head_commit: str
    diff_ref: str
    def __init__(self, task_id: _Optional[str] = ..., status: _Optional[str] = ..., outcome: _Optional[str] = ..., evidence_ids: _Optional[_Iterable[str]] = ..., session_id: _Optional[str] = ..., inbox_item_id: _Optional[str] = ..., input_kind: _Optional[str] = ..., head_commit: _Optional[str] = ..., diff_ref: _Optional[str] = ...) -> None: ...

class GraphRun(_message.Message):
    __slots__ = ("thread_id", "status", "nodes", "interrupt_reason")
    THREAD_ID_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    NODES_FIELD_NUMBER: _ClassVar[int]
    INTERRUPT_REASON_FIELD_NUMBER: _ClassVar[int]
    thread_id: str
    status: str
    nodes: _containers.RepeatedCompositeFieldContainer[GraphNodeResult]
    interrupt_reason: str
    def __init__(self, thread_id: _Optional[str] = ..., status: _Optional[str] = ..., nodes: _Optional[_Iterable[_Union[GraphNodeResult, _Mapping]]] = ..., interrupt_reason: _Optional[str] = ...) -> None: ...

class MemoryUnit(_message.Message):
    __slots__ = ("memory_id", "version", "tenant_id", "project_id", "form", "domain", "scope", "subject", "text", "content", "lifecycle_status", "trust", "confidence", "evidence_ids", "valid_from", "valid_until")
    MEMORY_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    PROJECT_ID_FIELD_NUMBER: _ClassVar[int]
    FORM_FIELD_NUMBER: _ClassVar[int]
    DOMAIN_FIELD_NUMBER: _ClassVar[int]
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    SUBJECT_FIELD_NUMBER: _ClassVar[int]
    TEXT_FIELD_NUMBER: _ClassVar[int]
    CONTENT_FIELD_NUMBER: _ClassVar[int]
    LIFECYCLE_STATUS_FIELD_NUMBER: _ClassVar[int]
    TRUST_FIELD_NUMBER: _ClassVar[int]
    CONFIDENCE_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_IDS_FIELD_NUMBER: _ClassVar[int]
    VALID_FROM_FIELD_NUMBER: _ClassVar[int]
    VALID_UNTIL_FIELD_NUMBER: _ClassVar[int]
    memory_id: str
    version: int
    tenant_id: str
    project_id: str
    form: str
    domain: str
    scope: str
    subject: str
    text: str
    content: _struct_pb2.Struct
    lifecycle_status: str
    trust: _common_pb2.TrustLevel
    confidence: float
    evidence_ids: _containers.RepeatedScalarFieldContainer[str]
    valid_from: str
    valid_until: str
    def __init__(self, memory_id: _Optional[str] = ..., version: _Optional[int] = ..., tenant_id: _Optional[str] = ..., project_id: _Optional[str] = ..., form: _Optional[str] = ..., domain: _Optional[str] = ..., scope: _Optional[str] = ..., subject: _Optional[str] = ..., text: _Optional[str] = ..., content: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., lifecycle_status: _Optional[str] = ..., trust: _Optional[_Union[_common_pb2.TrustLevel, str]] = ..., confidence: _Optional[float] = ..., evidence_ids: _Optional[_Iterable[str]] = ..., valid_from: _Optional[str] = ..., valid_until: _Optional[str] = ...) -> None: ...

class MemoryWriteRequest(_message.Message):
    __slots__ = ("scope", "idempotency_key", "memory", "touched_tenants")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    MEMORY_FIELD_NUMBER: _ClassVar[int]
    TOUCHED_TENANTS_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    idempotency_key: str
    memory: MemoryUnit
    touched_tenants: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., idempotency_key: _Optional[str] = ..., memory: _Optional[_Union[MemoryUnit, _Mapping]] = ..., touched_tenants: _Optional[_Iterable[str]] = ...) -> None: ...

class RetrieveRequest(_message.Message):
    __slots__ = ("scope", "task_id", "profile_id", "query", "token_budget", "as_of", "components")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    PROFILE_ID_FIELD_NUMBER: _ClassVar[int]
    QUERY_FIELD_NUMBER: _ClassVar[int]
    TOKEN_BUDGET_FIELD_NUMBER: _ClassVar[int]
    AS_OF_FIELD_NUMBER: _ClassVar[int]
    COMPONENTS_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    task_id: str
    profile_id: str
    query: str
    token_budget: int
    as_of: str
    components: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., task_id: _Optional[str] = ..., profile_id: _Optional[str] = ..., query: _Optional[str] = ..., token_budget: _Optional[int] = ..., as_of: _Optional[str] = ..., components: _Optional[_Iterable[str]] = ...) -> None: ...

class RetrievedMemory(_message.Message):
    __slots__ = ("memory", "score", "framing", "rendered")
    MEMORY_FIELD_NUMBER: _ClassVar[int]
    SCORE_FIELD_NUMBER: _ClassVar[int]
    FRAMING_FIELD_NUMBER: _ClassVar[int]
    RENDERED_FIELD_NUMBER: _ClassVar[int]
    memory: MemoryUnit
    score: float
    framing: str
    rendered: str
    def __init__(self, memory: _Optional[_Union[MemoryUnit, _Mapping]] = ..., score: _Optional[float] = ..., framing: _Optional[str] = ..., rendered: _Optional[str] = ...) -> None: ...

class RetrieveResponse(_message.Message):
    __slots__ = ("items", "conflicts", "abstained", "retrieval_id")
    ITEMS_FIELD_NUMBER: _ClassVar[int]
    CONFLICTS_FIELD_NUMBER: _ClassVar[int]
    ABSTAINED_FIELD_NUMBER: _ClassVar[int]
    RETRIEVAL_ID_FIELD_NUMBER: _ClassVar[int]
    items: _containers.RepeatedCompositeFieldContainer[RetrievedMemory]
    conflicts: _containers.RepeatedCompositeFieldContainer[_struct_pb2.Struct]
    abstained: bool
    retrieval_id: str
    def __init__(self, items: _Optional[_Iterable[_Union[RetrievedMemory, _Mapping]]] = ..., conflicts: _Optional[_Iterable[_Union[_struct_pb2.Struct, _Mapping]]] = ..., abstained: _Optional[bool] = ..., retrieval_id: _Optional[str] = ...) -> None: ...

class TransitionRequest(_message.Message):
    __slots__ = ("scope", "memory_id", "to", "evidence_ids", "reason")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    MEMORY_ID_FIELD_NUMBER: _ClassVar[int]
    TO_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_IDS_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    memory_id: str
    to: str
    evidence_ids: _containers.RepeatedScalarFieldContainer[str]
    reason: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., memory_id: _Optional[str] = ..., to: _Optional[str] = ..., evidence_ids: _Optional[_Iterable[str]] = ..., reason: _Optional[str] = ...) -> None: ...

class ForgetRequest(_message.Message):
    __slots__ = ("scope", "selector", "reason", "hard")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    SELECTOR_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    HARD_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    selector: _struct_pb2.Struct
    reason: str
    hard: bool
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., selector: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., reason: _Optional[str] = ..., hard: _Optional[bool] = ...) -> None: ...

class ForgetResponse(_message.Message):
    __slots__ = ("affected", "audit_id")
    AFFECTED_FIELD_NUMBER: _ClassVar[int]
    AUDIT_ID_FIELD_NUMBER: _ClassVar[int]
    affected: int
    audit_id: str
    def __init__(self, affected: _Optional[int] = ..., audit_id: _Optional[str] = ...) -> None: ...

class MemoryRef(_message.Message):
    __slots__ = ("scope", "memory_id")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    MEMORY_ID_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    memory_id: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., memory_id: _Optional[str] = ...) -> None: ...

class FeedbackRequest(_message.Message):
    __slots__ = ("scope", "retrieval_id", "memory_id", "signal")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    RETRIEVAL_ID_FIELD_NUMBER: _ClassVar[int]
    MEMORY_ID_FIELD_NUMBER: _ClassVar[int]
    SIGNAL_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    retrieval_id: str
    memory_id: str
    signal: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., retrieval_id: _Optional[str] = ..., memory_id: _Optional[str] = ..., signal: _Optional[str] = ...) -> None: ...

class CaptureRequest(_message.Message):
    __slots__ = ("scope", "task_id", "outcome", "evidence_ids", "episode")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    OUTCOME_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_IDS_FIELD_NUMBER: _ClassVar[int]
    EPISODE_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    task_id: str
    outcome: str
    evidence_ids: _containers.RepeatedScalarFieldContainer[str]
    episode: _struct_pb2.Struct
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., task_id: _Optional[str] = ..., outcome: _Optional[str] = ..., evidence_ids: _Optional[_Iterable[str]] = ..., episode: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ...) -> None: ...

class CaptureResponse(_message.Message):
    __slots__ = ("candidate_ids",)
    CANDIDATE_IDS_FIELD_NUMBER: _ClassVar[int]
    candidate_ids: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, candidate_ids: _Optional[_Iterable[str]] = ...) -> None: ...

class ConsolidateRequest(_message.Message):
    __slots__ = ("scope", "mode")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    MODE_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    mode: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., mode: _Optional[str] = ...) -> None: ...

class ConsolidateResponse(_message.Message):
    __slots__ = ("job_id", "patterns", "skill_proposals")
    JOB_ID_FIELD_NUMBER: _ClassVar[int]
    PATTERNS_FIELD_NUMBER: _ClassVar[int]
    SKILL_PROPOSALS_FIELD_NUMBER: _ClassVar[int]
    job_id: str
    patterns: int
    skill_proposals: int
    def __init__(self, job_id: _Optional[str] = ..., patterns: _Optional[int] = ..., skill_proposals: _Optional[int] = ...) -> None: ...

class AssembleRequest(_message.Message):
    __slots__ = ("contract", "profile", "token_budget", "instruction_delivery", "touched_paths")
    CONTRACT_FIELD_NUMBER: _ClassVar[int]
    PROFILE_FIELD_NUMBER: _ClassVar[int]
    TOKEN_BUDGET_FIELD_NUMBER: _ClassVar[int]
    INSTRUCTION_DELIVERY_FIELD_NUMBER: _ClassVar[int]
    TOUCHED_PATHS_FIELD_NUMBER: _ClassVar[int]
    contract: _common_pb2.TaskContract
    profile: str
    token_budget: int
    instruction_delivery: str
    touched_paths: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, contract: _Optional[_Union[_common_pb2.TaskContract, _Mapping]] = ..., profile: _Optional[str] = ..., token_budget: _Optional[int] = ..., instruction_delivery: _Optional[str] = ..., touched_paths: _Optional[_Iterable[str]] = ...) -> None: ...

class ContextSlot(_message.Message):
    __slots__ = ("name", "framing", "content", "tokens", "source_refs")
    NAME_FIELD_NUMBER: _ClassVar[int]
    FRAMING_FIELD_NUMBER: _ClassVar[int]
    CONTENT_FIELD_NUMBER: _ClassVar[int]
    TOKENS_FIELD_NUMBER: _ClassVar[int]
    SOURCE_REFS_FIELD_NUMBER: _ClassVar[int]
    name: str
    framing: str
    content: str
    tokens: int
    source_refs: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, name: _Optional[str] = ..., framing: _Optional[str] = ..., content: _Optional[str] = ..., tokens: _Optional[int] = ..., source_refs: _Optional[_Iterable[str]] = ...) -> None: ...

class ContextPackage(_message.Message):
    __slots__ = ("package_id", "digest", "slots", "fidelity_ledger", "tokens", "system", "prefix")
    PACKAGE_ID_FIELD_NUMBER: _ClassVar[int]
    DIGEST_FIELD_NUMBER: _ClassVar[int]
    SLOTS_FIELD_NUMBER: _ClassVar[int]
    FIDELITY_LEDGER_FIELD_NUMBER: _ClassVar[int]
    TOKENS_FIELD_NUMBER: _ClassVar[int]
    SYSTEM_FIELD_NUMBER: _ClassVar[int]
    PREFIX_FIELD_NUMBER: _ClassVar[int]
    package_id: str
    digest: str
    slots: _containers.RepeatedCompositeFieldContainer[ContextSlot]
    fidelity_ledger: _containers.RepeatedCompositeFieldContainer[_struct_pb2.Struct]
    tokens: int
    system: str
    prefix: str
    def __init__(self, package_id: _Optional[str] = ..., digest: _Optional[str] = ..., slots: _Optional[_Iterable[_Union[ContextSlot, _Mapping]]] = ..., fidelity_ledger: _Optional[_Iterable[_Union[_struct_pb2.Struct, _Mapping]]] = ..., tokens: _Optional[int] = ..., system: _Optional[str] = ..., prefix: _Optional[str] = ...) -> None: ...

class IndexRequest(_message.Message):
    __slots__ = ("scope", "repo_path", "repo_id", "commit")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    REPO_PATH_FIELD_NUMBER: _ClassVar[int]
    REPO_ID_FIELD_NUMBER: _ClassVar[int]
    COMMIT_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    repo_path: str
    repo_id: str
    commit: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., repo_path: _Optional[str] = ..., repo_id: _Optional[str] = ..., commit: _Optional[str] = ...) -> None: ...

class IndexResult(_message.Message):
    __slots__ = ("files", "symbols", "endpoints", "dependencies", "digest")
    FILES_FIELD_NUMBER: _ClassVar[int]
    SYMBOLS_FIELD_NUMBER: _ClassVar[int]
    ENDPOINTS_FIELD_NUMBER: _ClassVar[int]
    DEPENDENCIES_FIELD_NUMBER: _ClassVar[int]
    DIGEST_FIELD_NUMBER: _ClassVar[int]
    files: int
    symbols: int
    endpoints: int
    dependencies: int
    digest: str
    def __init__(self, files: _Optional[int] = ..., symbols: _Optional[int] = ..., endpoints: _Optional[int] = ..., dependencies: _Optional[int] = ..., digest: _Optional[str] = ...) -> None: ...

class ImpactRequest(_message.Message):
    __slots__ = ("scope", "node_kind", "identity_key", "depth", "kinds")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    NODE_KIND_FIELD_NUMBER: _ClassVar[int]
    IDENTITY_KEY_FIELD_NUMBER: _ClassVar[int]
    DEPTH_FIELD_NUMBER: _ClassVar[int]
    KINDS_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    node_kind: str
    identity_key: str
    depth: int
    kinds: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., node_kind: _Optional[str] = ..., identity_key: _Optional[str] = ..., depth: _Optional[int] = ..., kinds: _Optional[_Iterable[str]] = ...) -> None: ...

class ImpactResult(_message.Message):
    __slots__ = ("nodes",)
    NODES_FIELD_NUMBER: _ClassVar[int]
    nodes: _containers.RepeatedCompositeFieldContainer[_struct_pb2.Struct]
    def __init__(self, nodes: _Optional[_Iterable[_Union[_struct_pb2.Struct, _Mapping]]] = ...) -> None: ...

class TraceRequest(_message.Message):
    __slots__ = ("scope", "node_kind", "identity_key")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    NODE_KIND_FIELD_NUMBER: _ClassVar[int]
    IDENTITY_KEY_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    node_kind: str
    identity_key: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., node_kind: _Optional[str] = ..., identity_key: _Optional[str] = ...) -> None: ...

class SymbolRequest(_message.Message):
    __slots__ = ("scope", "repo_id", "symbol", "package")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    REPO_ID_FIELD_NUMBER: _ClassVar[int]
    SYMBOL_FIELD_NUMBER: _ClassVar[int]
    PACKAGE_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    repo_id: str
    symbol: str
    package: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., repo_id: _Optional[str] = ..., symbol: _Optional[str] = ..., package: _Optional[str] = ...) -> None: ...

class SymbolResult(_message.Message):
    __slots__ = ("exists", "locked_version", "locations")
    EXISTS_FIELD_NUMBER: _ClassVar[int]
    LOCKED_VERSION_FIELD_NUMBER: _ClassVar[int]
    LOCATIONS_FIELD_NUMBER: _ClassVar[int]
    exists: bool
    locked_version: str
    locations: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, exists: _Optional[bool] = ..., locked_version: _Optional[str] = ..., locations: _Optional[_Iterable[str]] = ...) -> None: ...

class SearchRequest(_message.Message):
    __slots__ = ("scope", "query", "k", "kinds")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    QUERY_FIELD_NUMBER: _ClassVar[int]
    K_FIELD_NUMBER: _ClassVar[int]
    KINDS_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    query: str
    k: int
    kinds: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., query: _Optional[str] = ..., k: _Optional[int] = ..., kinds: _Optional[_Iterable[str]] = ...) -> None: ...

class SearchResult(_message.Message):
    __slots__ = ("hits",)
    HITS_FIELD_NUMBER: _ClassVar[int]
    hits: _containers.RepeatedCompositeFieldContainer[_struct_pb2.Struct]
    def __init__(self, hits: _Optional[_Iterable[_Union[_struct_pb2.Struct, _Mapping]]] = ...) -> None: ...

class AttributionRequest(_message.Message):
    __slots__ = ("contract", "attempt", "error_text", "error_code", "check_results", "workspace_fingerprint", "previous_fingerprint", "history")
    CONTRACT_FIELD_NUMBER: _ClassVar[int]
    ATTEMPT_FIELD_NUMBER: _ClassVar[int]
    ERROR_TEXT_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    CHECK_RESULTS_FIELD_NUMBER: _ClassVar[int]
    WORKSPACE_FINGERPRINT_FIELD_NUMBER: _ClassVar[int]
    PREVIOUS_FINGERPRINT_FIELD_NUMBER: _ClassVar[int]
    HISTORY_FIELD_NUMBER: _ClassVar[int]
    contract: _common_pb2.TaskContract
    attempt: int
    error_text: str
    error_code: str
    check_results: _containers.RepeatedCompositeFieldContainer[_struct_pb2.Struct]
    workspace_fingerprint: str
    previous_fingerprint: str
    history: _containers.RepeatedCompositeFieldContainer[_struct_pb2.Struct]
    def __init__(self, contract: _Optional[_Union[_common_pb2.TaskContract, _Mapping]] = ..., attempt: _Optional[int] = ..., error_text: _Optional[str] = ..., error_code: _Optional[str] = ..., check_results: _Optional[_Iterable[_Union[_struct_pb2.Struct, _Mapping]]] = ..., workspace_fingerprint: _Optional[str] = ..., previous_fingerprint: _Optional[str] = ..., history: _Optional[_Iterable[_Union[_struct_pb2.Struct, _Mapping]]] = ...) -> None: ...

class Attribution(_message.Message):
    __slots__ = ("attribution_id", "failure_class", "confidence", "decided_by", "root_cause", "root_cause_key", "signals", "similar_memory_ids", "recovery_kind", "recovery_instructions", "refs", "escalate")
    ATTRIBUTION_ID_FIELD_NUMBER: _ClassVar[int]
    FAILURE_CLASS_FIELD_NUMBER: _ClassVar[int]
    CONFIDENCE_FIELD_NUMBER: _ClassVar[int]
    DECIDED_BY_FIELD_NUMBER: _ClassVar[int]
    ROOT_CAUSE_FIELD_NUMBER: _ClassVar[int]
    ROOT_CAUSE_KEY_FIELD_NUMBER: _ClassVar[int]
    SIGNALS_FIELD_NUMBER: _ClassVar[int]
    SIMILAR_MEMORY_IDS_FIELD_NUMBER: _ClassVar[int]
    RECOVERY_KIND_FIELD_NUMBER: _ClassVar[int]
    RECOVERY_INSTRUCTIONS_FIELD_NUMBER: _ClassVar[int]
    REFS_FIELD_NUMBER: _ClassVar[int]
    ESCALATE_FIELD_NUMBER: _ClassVar[int]
    attribution_id: str
    failure_class: str
    confidence: float
    decided_by: _common_pb2.DecidedBy
    root_cause: str
    root_cause_key: str
    signals: _containers.RepeatedScalarFieldContainer[str]
    similar_memory_ids: _containers.RepeatedScalarFieldContainer[str]
    recovery_kind: str
    recovery_instructions: str
    refs: _containers.RepeatedScalarFieldContainer[str]
    escalate: bool
    def __init__(self, attribution_id: _Optional[str] = ..., failure_class: _Optional[str] = ..., confidence: _Optional[float] = ..., decided_by: _Optional[_Union[_common_pb2.DecidedBy, str]] = ..., root_cause: _Optional[str] = ..., root_cause_key: _Optional[str] = ..., signals: _Optional[_Iterable[str]] = ..., similar_memory_ids: _Optional[_Iterable[str]] = ..., recovery_kind: _Optional[str] = ..., recovery_instructions: _Optional[str] = ..., refs: _Optional[_Iterable[str]] = ..., escalate: _Optional[bool] = ...) -> None: ...

class BenchmarkRequest(_message.Message):
    __slots__ = ("config", "task_ids", "trials", "revision", "se_memory")
    CONFIG_FIELD_NUMBER: _ClassVar[int]
    TASK_IDS_FIELD_NUMBER: _ClassVar[int]
    TRIALS_FIELD_NUMBER: _ClassVar[int]
    REVISION_FIELD_NUMBER: _ClassVar[int]
    SE_MEMORY_FIELD_NUMBER: _ClassVar[int]
    config: str
    task_ids: _containers.RepeatedScalarFieldContainer[str]
    trials: int
    revision: str
    se_memory: bool
    def __init__(self, config: _Optional[str] = ..., task_ids: _Optional[_Iterable[str]] = ..., trials: _Optional[int] = ..., revision: _Optional[str] = ..., se_memory: _Optional[bool] = ...) -> None: ...

class BenchmarkReport(_message.Message):
    __slots__ = ("report_id", "kpis", "report_ref")
    REPORT_ID_FIELD_NUMBER: _ClassVar[int]
    KPIS_FIELD_NUMBER: _ClassVar[int]
    REPORT_REF_FIELD_NUMBER: _ClassVar[int]
    report_id: str
    kpis: _struct_pb2.Struct
    report_ref: str
    def __init__(self, report_id: _Optional[str] = ..., kpis: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., report_ref: _Optional[str] = ...) -> None: ...
