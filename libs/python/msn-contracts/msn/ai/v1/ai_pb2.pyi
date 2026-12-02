from google.protobuf import struct_pb2 as _struct_pb2
from msn.common.v1 import common_pb2 as _common_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class TriageVerifyResult(_message.Message):
    __slots__ = ("kind", "passed", "not_run", "examined", "total", "summary", "observations")
    KIND_FIELD_NUMBER: _ClassVar[int]
    PASSED_FIELD_NUMBER: _ClassVar[int]
    NOT_RUN_FIELD_NUMBER: _ClassVar[int]
    EXAMINED_FIELD_NUMBER: _ClassVar[int]
    TOTAL_FIELD_NUMBER: _ClassVar[int]
    SUMMARY_FIELD_NUMBER: _ClassVar[int]
    OBSERVATIONS_FIELD_NUMBER: _ClassVar[int]
    kind: str
    passed: bool
    not_run: bool
    examined: int
    total: int
    summary: str
    observations: _struct_pb2.Struct
    def __init__(self, kind: _Optional[str] = ..., passed: _Optional[bool] = ..., not_run: _Optional[bool] = ..., examined: _Optional[int] = ..., total: _Optional[int] = ..., summary: _Optional[str] = ..., observations: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ...) -> None: ...

class TriageMetricDelta(_message.Message):
    __slots__ = ("name", "current", "baseline", "unit", "threshold", "higher_is_worse")
    NAME_FIELD_NUMBER: _ClassVar[int]
    CURRENT_FIELD_NUMBER: _ClassVar[int]
    BASELINE_FIELD_NUMBER: _ClassVar[int]
    UNIT_FIELD_NUMBER: _ClassVar[int]
    THRESHOLD_FIELD_NUMBER: _ClassVar[int]
    HIGHER_IS_WORSE_FIELD_NUMBER: _ClassVar[int]
    name: str
    current: float
    baseline: float
    unit: str
    threshold: float
    higher_is_worse: bool
    def __init__(self, name: _Optional[str] = ..., current: _Optional[float] = ..., baseline: _Optional[float] = ..., unit: _Optional[str] = ..., threshold: _Optional[float] = ..., higher_is_worse: _Optional[bool] = ...) -> None: ...

class TriageChangeRef(_message.Message):
    __slots__ = ("ref", "work_item_id", "task_id", "title", "risk_tier", "head_commit", "files", "diff_summary")
    REF_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    RISK_TIER_FIELD_NUMBER: _ClassVar[int]
    HEAD_COMMIT_FIELD_NUMBER: _ClassVar[int]
    FILES_FIELD_NUMBER: _ClassVar[int]
    DIFF_SUMMARY_FIELD_NUMBER: _ClassVar[int]
    ref: str
    work_item_id: str
    task_id: str
    title: str
    risk_tier: str
    head_commit: str
    files: _containers.RepeatedScalarFieldContainer[str]
    diff_summary: str
    def __init__(self, ref: _Optional[str] = ..., work_item_id: _Optional[str] = ..., task_id: _Optional[str] = ..., title: _Optional[str] = ..., risk_tier: _Optional[str] = ..., head_commit: _Optional[str] = ..., files: _Optional[_Iterable[str]] = ..., diff_summary: _Optional[str] = ...) -> None: ...

class TriageLogLine(_message.Message):
    __slots__ = ("line", "at", "stream", "source")
    LINE_FIELD_NUMBER: _ClassVar[int]
    AT_FIELD_NUMBER: _ClassVar[int]
    STREAM_FIELD_NUMBER: _ClassVar[int]
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    line: str
    at: str
    stream: str
    source: str
    def __init__(self, line: _Optional[str] = ..., at: _Optional[str] = ..., stream: _Optional[str] = ..., source: _Optional[str] = ...) -> None: ...

class TriageRollbackInfo(_message.Message):
    __slots__ = ("available", "strategy", "to_version", "status")
    AVAILABLE_FIELD_NUMBER: _ClassVar[int]
    STRATEGY_FIELD_NUMBER: _ClassVar[int]
    TO_VERSION_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    available: bool
    strategy: str
    to_version: str
    status: str
    def __init__(self, available: _Optional[bool] = ..., strategy: _Optional[str] = ..., to_version: _Optional[str] = ..., status: _Optional[str] = ...) -> None: ...

class TriageDeploymentRequest(_message.Message):
    __slots__ = ("scope", "trigger", "release_id", "deployment_id", "project_id", "version", "environment", "environment_kind", "production", "reason", "healthy", "verify", "metrics", "changes", "logs", "rollback", "mode")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TRIGGER_FIELD_NUMBER: _ClassVar[int]
    RELEASE_ID_FIELD_NUMBER: _ClassVar[int]
    DEPLOYMENT_ID_FIELD_NUMBER: _ClassVar[int]
    PROJECT_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    ENVIRONMENT_FIELD_NUMBER: _ClassVar[int]
    ENVIRONMENT_KIND_FIELD_NUMBER: _ClassVar[int]
    PRODUCTION_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    HEALTHY_FIELD_NUMBER: _ClassVar[int]
    VERIFY_FIELD_NUMBER: _ClassVar[int]
    METRICS_FIELD_NUMBER: _ClassVar[int]
    CHANGES_FIELD_NUMBER: _ClassVar[int]
    LOGS_FIELD_NUMBER: _ClassVar[int]
    ROLLBACK_FIELD_NUMBER: _ClassVar[int]
    MODE_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    trigger: str
    release_id: str
    deployment_id: str
    project_id: str
    version: str
    environment: str
    environment_kind: str
    production: bool
    reason: str
    healthy: bool
    verify: _containers.RepeatedCompositeFieldContainer[TriageVerifyResult]
    metrics: _containers.RepeatedCompositeFieldContainer[TriageMetricDelta]
    changes: _containers.RepeatedCompositeFieldContainer[TriageChangeRef]
    logs: _containers.RepeatedCompositeFieldContainer[TriageLogLine]
    rollback: TriageRollbackInfo
    mode: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., trigger: _Optional[str] = ..., release_id: _Optional[str] = ..., deployment_id: _Optional[str] = ..., project_id: _Optional[str] = ..., version: _Optional[str] = ..., environment: _Optional[str] = ..., environment_kind: _Optional[str] = ..., production: _Optional[bool] = ..., reason: _Optional[str] = ..., healthy: _Optional[bool] = ..., verify: _Optional[_Iterable[_Union[TriageVerifyResult, _Mapping]]] = ..., metrics: _Optional[_Iterable[_Union[TriageMetricDelta, _Mapping]]] = ..., changes: _Optional[_Iterable[_Union[TriageChangeRef, _Mapping]]] = ..., logs: _Optional[_Iterable[_Union[TriageLogLine, _Mapping]]] = ..., rollback: _Optional[_Union[TriageRollbackInfo, _Mapping]] = ..., mode: _Optional[str] = ...) -> None: ...

class TriageEvidenceItem(_message.Message):
    __slots__ = ("id", "kind", "text")
    ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    TEXT_FIELD_NUMBER: _ClassVar[int]
    id: str
    kind: str
    text: str
    def __init__(self, id: _Optional[str] = ..., kind: _Optional[str] = ..., text: _Optional[str] = ...) -> None: ...

class TriageSupportingClaim(_message.Message):
    __slots__ = ("text", "citations")
    TEXT_FIELD_NUMBER: _ClassVar[int]
    CITATIONS_FIELD_NUMBER: _ClassVar[int]
    text: str
    citations: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, text: _Optional[str] = ..., citations: _Optional[_Iterable[str]] = ...) -> None: ...

class TriageHypothesis(_message.Message):
    __slots__ = ("id", "title", "category", "confidence", "claims", "evidence_refs", "suspected_change_ref", "suspected_work_item_id", "suspected_task_id", "suspected_commit", "source")
    ID_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    CATEGORY_FIELD_NUMBER: _ClassVar[int]
    CONFIDENCE_FIELD_NUMBER: _ClassVar[int]
    CLAIMS_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_REFS_FIELD_NUMBER: _ClassVar[int]
    SUSPECTED_CHANGE_REF_FIELD_NUMBER: _ClassVar[int]
    SUSPECTED_WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    SUSPECTED_TASK_ID_FIELD_NUMBER: _ClassVar[int]
    SUSPECTED_COMMIT_FIELD_NUMBER: _ClassVar[int]
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    id: str
    title: str
    category: str
    confidence: float
    claims: _containers.RepeatedCompositeFieldContainer[TriageSupportingClaim]
    evidence_refs: _containers.RepeatedScalarFieldContainer[str]
    suspected_change_ref: str
    suspected_work_item_id: str
    suspected_task_id: str
    suspected_commit: str
    source: str
    def __init__(self, id: _Optional[str] = ..., title: _Optional[str] = ..., category: _Optional[str] = ..., confidence: _Optional[float] = ..., claims: _Optional[_Iterable[_Union[TriageSupportingClaim, _Mapping]]] = ..., evidence_refs: _Optional[_Iterable[str]] = ..., suspected_change_ref: _Optional[str] = ..., suspected_work_item_id: _Optional[str] = ..., suspected_task_id: _Optional[str] = ..., suspected_commit: _Optional[str] = ..., source: _Optional[str] = ...) -> None: ...

class TriageGroundingStats(_message.Message):
    __slots__ = ("claims_checked", "claims_dropped", "hypotheses_dropped", "dropped")
    CLAIMS_CHECKED_FIELD_NUMBER: _ClassVar[int]
    CLAIMS_DROPPED_FIELD_NUMBER: _ClassVar[int]
    HYPOTHESES_DROPPED_FIELD_NUMBER: _ClassVar[int]
    DROPPED_FIELD_NUMBER: _ClassVar[int]
    claims_checked: int
    claims_dropped: int
    hypotheses_dropped: int
    dropped: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, claims_checked: _Optional[int] = ..., claims_dropped: _Optional[int] = ..., hypotheses_dropped: _Optional[int] = ..., dropped: _Optional[_Iterable[str]] = ...) -> None: ...

class DeploymentTriageReport(_message.Message):
    __slots__ = ("report_id", "trigger", "release_id", "deployment_id", "hypotheses", "recommended_action", "action_rationale", "allowed_actions", "suspected_change_ref", "suspected_work_item_id", "suspected_task_id", "suspected_commit", "decided_by", "summary", "grounding", "evidence", "notes", "side_effects")
    REPORT_ID_FIELD_NUMBER: _ClassVar[int]
    TRIGGER_FIELD_NUMBER: _ClassVar[int]
    RELEASE_ID_FIELD_NUMBER: _ClassVar[int]
    DEPLOYMENT_ID_FIELD_NUMBER: _ClassVar[int]
    HYPOTHESES_FIELD_NUMBER: _ClassVar[int]
    RECOMMENDED_ACTION_FIELD_NUMBER: _ClassVar[int]
    ACTION_RATIONALE_FIELD_NUMBER: _ClassVar[int]
    ALLOWED_ACTIONS_FIELD_NUMBER: _ClassVar[int]
    SUSPECTED_CHANGE_REF_FIELD_NUMBER: _ClassVar[int]
    SUSPECTED_WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    SUSPECTED_TASK_ID_FIELD_NUMBER: _ClassVar[int]
    SUSPECTED_COMMIT_FIELD_NUMBER: _ClassVar[int]
    DECIDED_BY_FIELD_NUMBER: _ClassVar[int]
    SUMMARY_FIELD_NUMBER: _ClassVar[int]
    GROUNDING_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_FIELD_NUMBER: _ClassVar[int]
    NOTES_FIELD_NUMBER: _ClassVar[int]
    SIDE_EFFECTS_FIELD_NUMBER: _ClassVar[int]
    report_id: str
    trigger: str
    release_id: str
    deployment_id: str
    hypotheses: _containers.RepeatedCompositeFieldContainer[TriageHypothesis]
    recommended_action: str
    action_rationale: str
    allowed_actions: _containers.RepeatedScalarFieldContainer[str]
    suspected_change_ref: str
    suspected_work_item_id: str
    suspected_task_id: str
    suspected_commit: str
    decided_by: str
    summary: str
    grounding: TriageGroundingStats
    evidence: _containers.RepeatedCompositeFieldContainer[TriageEvidenceItem]
    notes: _containers.RepeatedScalarFieldContainer[str]
    side_effects: str
    def __init__(self, report_id: _Optional[str] = ..., trigger: _Optional[str] = ..., release_id: _Optional[str] = ..., deployment_id: _Optional[str] = ..., hypotheses: _Optional[_Iterable[_Union[TriageHypothesis, _Mapping]]] = ..., recommended_action: _Optional[str] = ..., action_rationale: _Optional[str] = ..., allowed_actions: _Optional[_Iterable[str]] = ..., suspected_change_ref: _Optional[str] = ..., suspected_work_item_id: _Optional[str] = ..., suspected_task_id: _Optional[str] = ..., suspected_commit: _Optional[str] = ..., decided_by: _Optional[str] = ..., summary: _Optional[str] = ..., grounding: _Optional[_Union[TriageGroundingStats, _Mapping]] = ..., evidence: _Optional[_Iterable[_Union[TriageEvidenceItem, _Mapping]]] = ..., notes: _Optional[_Iterable[str]] = ..., side_effects: _Optional[str] = ...) -> None: ...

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
    __slots__ = ("question_id", "text", "options", "recommended", "dimension", "blocking", "rationale")
    QUESTION_ID_FIELD_NUMBER: _ClassVar[int]
    TEXT_FIELD_NUMBER: _ClassVar[int]
    OPTIONS_FIELD_NUMBER: _ClassVar[int]
    RECOMMENDED_FIELD_NUMBER: _ClassVar[int]
    DIMENSION_FIELD_NUMBER: _ClassVar[int]
    BLOCKING_FIELD_NUMBER: _ClassVar[int]
    RATIONALE_FIELD_NUMBER: _ClassVar[int]
    question_id: str
    text: str
    options: _containers.RepeatedScalarFieldContainer[str]
    recommended: str
    dimension: str
    blocking: bool
    rationale: str
    def __init__(self, question_id: _Optional[str] = ..., text: _Optional[str] = ..., options: _Optional[_Iterable[str]] = ..., recommended: _Optional[str] = ..., dimension: _Optional[str] = ..., blocking: _Optional[bool] = ..., rationale: _Optional[str] = ...) -> None: ...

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

class DiscoverRequest(_message.Message):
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

class DiscoveryBrief(_message.Message):
    __slots__ = ("brief", "ready", "phase", "gaps", "required_topics")
    BRIEF_FIELD_NUMBER: _ClassVar[int]
    READY_FIELD_NUMBER: _ClassVar[int]
    PHASE_FIELD_NUMBER: _ClassVar[int]
    GAPS_FIELD_NUMBER: _ClassVar[int]
    REQUIRED_TOPICS_FIELD_NUMBER: _ClassVar[int]
    brief: _struct_pb2.Struct
    ready: bool
    phase: str
    gaps: _containers.RepeatedScalarFieldContainer[str]
    required_topics: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, brief: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., ready: _Optional[bool] = ..., phase: _Optional[str] = ..., gaps: _Optional[_Iterable[str]] = ..., required_topics: _Optional[_Iterable[str]] = ...) -> None: ...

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
    __slots__ = ("goal", "non_goals", "behaviors_ears", "rules", "acceptance", "open_questions", "constraints", "requirements")
    GOAL_FIELD_NUMBER: _ClassVar[int]
    NON_GOALS_FIELD_NUMBER: _ClassVar[int]
    BEHAVIORS_EARS_FIELD_NUMBER: _ClassVar[int]
    RULES_FIELD_NUMBER: _ClassVar[int]
    ACCEPTANCE_FIELD_NUMBER: _ClassVar[int]
    OPEN_QUESTIONS_FIELD_NUMBER: _ClassVar[int]
    CONSTRAINTS_FIELD_NUMBER: _ClassVar[int]
    REQUIREMENTS_FIELD_NUMBER: _ClassVar[int]
    goal: str
    non_goals: _containers.RepeatedScalarFieldContainer[str]
    behaviors_ears: _containers.RepeatedScalarFieldContainer[str]
    rules: _containers.RepeatedScalarFieldContainer[str]
    acceptance: _containers.RepeatedCompositeFieldContainer[_common_pb2.AcceptanceCriterion]
    open_questions: _containers.RepeatedCompositeFieldContainer[Question]
    constraints: _containers.RepeatedScalarFieldContainer[str]
    requirements: _containers.RepeatedCompositeFieldContainer[Requirement]
    def __init__(self, goal: _Optional[str] = ..., non_goals: _Optional[_Iterable[str]] = ..., behaviors_ears: _Optional[_Iterable[str]] = ..., rules: _Optional[_Iterable[str]] = ..., acceptance: _Optional[_Iterable[_Union[_common_pb2.AcceptanceCriterion, _Mapping]]] = ..., open_questions: _Optional[_Iterable[_Union[Question, _Mapping]]] = ..., constraints: _Optional[_Iterable[str]] = ..., requirements: _Optional[_Iterable[_Union[Requirement, _Mapping]]] = ...) -> None: ...

class Requirement(_message.Message):
    __slots__ = ("id", "kind", "text", "priority", "acceptance_refs", "source")
    ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    TEXT_FIELD_NUMBER: _ClassVar[int]
    PRIORITY_FIELD_NUMBER: _ClassVar[int]
    ACCEPTANCE_REFS_FIELD_NUMBER: _ClassVar[int]
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    id: str
    kind: str
    text: str
    priority: str
    acceptance_refs: _containers.RepeatedScalarFieldContainer[str]
    source: str
    def __init__(self, id: _Optional[str] = ..., kind: _Optional[str] = ..., text: _Optional[str] = ..., priority: _Optional[str] = ..., acceptance_refs: _Optional[_Iterable[str]] = ..., source: _Optional[str] = ...) -> None: ...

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
    __slots__ = ("id", "role", "title", "depends_on", "side_effect_class", "acceptance_refs", "ownership_paths", "output_contract", "budget", "description")
    ID_FIELD_NUMBER: _ClassVar[int]
    ROLE_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    DEPENDS_ON_FIELD_NUMBER: _ClassVar[int]
    SIDE_EFFECT_CLASS_FIELD_NUMBER: _ClassVar[int]
    ACCEPTANCE_REFS_FIELD_NUMBER: _ClassVar[int]
    OWNERSHIP_PATHS_FIELD_NUMBER: _ClassVar[int]
    OUTPUT_CONTRACT_FIELD_NUMBER: _ClassVar[int]
    BUDGET_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_FIELD_NUMBER: _ClassVar[int]
    id: str
    role: _common_pb2.AgentRole
    title: str
    depends_on: _containers.RepeatedScalarFieldContainer[str]
    side_effect_class: _common_pb2.SideEffectClass
    acceptance_refs: _containers.RepeatedScalarFieldContainer[str]
    ownership_paths: _containers.RepeatedScalarFieldContainer[str]
    output_contract: str
    budget: _common_pb2.Budget
    description: str
    def __init__(self, id: _Optional[str] = ..., role: _Optional[_Union[_common_pb2.AgentRole, str]] = ..., title: _Optional[str] = ..., depends_on: _Optional[_Iterable[str]] = ..., side_effect_class: _Optional[_Union[_common_pb2.SideEffectClass, str]] = ..., acceptance_refs: _Optional[_Iterable[str]] = ..., ownership_paths: _Optional[_Iterable[str]] = ..., output_contract: _Optional[str] = ..., budget: _Optional[_Union[_common_pb2.Budget, _Mapping]] = ..., description: _Optional[str] = ...) -> None: ...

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
    __slots__ = ("scope", "spec", "work_item_id")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    SPEC_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    spec: SpecDraft
    work_item_id: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., spec: _Optional[_Union[SpecDraft, _Mapping]] = ..., work_item_id: _Optional[str] = ...) -> None: ...

class ReplayResult(_message.Message):
    __slots__ = ("score", "gaps")
    SCORE_FIELD_NUMBER: _ClassVar[int]
    GAPS_FIELD_NUMBER: _ClassVar[int]
    score: float
    gaps: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, score: _Optional[float] = ..., gaps: _Optional[_Iterable[str]] = ...) -> None: ...

class IncidentSignal(_message.Message):
    __slots__ = ("name", "kind", "source", "message", "observed_at", "value", "severity", "labels")
    class LabelsEntry(_message.Message):
        __slots__ = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: str
        value: str
        def __init__(self, key: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...
    NAME_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_FIELD_NUMBER: _ClassVar[int]
    OBSERVED_AT_FIELD_NUMBER: _ClassVar[int]
    VALUE_FIELD_NUMBER: _ClassVar[int]
    SEVERITY_FIELD_NUMBER: _ClassVar[int]
    LABELS_FIELD_NUMBER: _ClassVar[int]
    name: str
    kind: str
    source: str
    message: str
    observed_at: str
    value: float
    severity: str
    labels: _containers.ScalarMap[str, str]
    def __init__(self, name: _Optional[str] = ..., kind: _Optional[str] = ..., source: _Optional[str] = ..., message: _Optional[str] = ..., observed_at: _Optional[str] = ..., value: _Optional[float] = ..., severity: _Optional[str] = ..., labels: _Optional[_Mapping[str, str]] = ...) -> None: ...

class IncidentChange(_message.Message):
    __slots__ = ("ref", "work_item_id", "title", "risk_tier", "head_commit", "files", "diff_summary")
    REF_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    RISK_TIER_FIELD_NUMBER: _ClassVar[int]
    HEAD_COMMIT_FIELD_NUMBER: _ClassVar[int]
    FILES_FIELD_NUMBER: _ClassVar[int]
    DIFF_SUMMARY_FIELD_NUMBER: _ClassVar[int]
    ref: str
    work_item_id: str
    title: str
    risk_tier: str
    head_commit: str
    files: _containers.RepeatedScalarFieldContainer[str]
    diff_summary: str
    def __init__(self, ref: _Optional[str] = ..., work_item_id: _Optional[str] = ..., title: _Optional[str] = ..., risk_tier: _Optional[str] = ..., head_commit: _Optional[str] = ..., files: _Optional[_Iterable[str]] = ..., diff_summary: _Optional[str] = ...) -> None: ...

class RcaEvidenceRef(_message.Message):
    __slots__ = ("kind", "ref", "summary")
    KIND_FIELD_NUMBER: _ClassVar[int]
    REF_FIELD_NUMBER: _ClassVar[int]
    SUMMARY_FIELD_NUMBER: _ClassVar[int]
    kind: str
    ref: str
    summary: str
    def __init__(self, kind: _Optional[str] = ..., ref: _Optional[str] = ..., summary: _Optional[str] = ...) -> None: ...

class DeterministicRca(_message.Message):
    __slots__ = ("suspected_cause", "confidence", "recommended_action", "suspected_release_id", "suspected_deployment_id", "suspected_work_item_ids", "evidence")
    SUSPECTED_CAUSE_FIELD_NUMBER: _ClassVar[int]
    CONFIDENCE_FIELD_NUMBER: _ClassVar[int]
    RECOMMENDED_ACTION_FIELD_NUMBER: _ClassVar[int]
    SUSPECTED_RELEASE_ID_FIELD_NUMBER: _ClassVar[int]
    SUSPECTED_DEPLOYMENT_ID_FIELD_NUMBER: _ClassVar[int]
    SUSPECTED_WORK_ITEM_IDS_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_FIELD_NUMBER: _ClassVar[int]
    suspected_cause: str
    confidence: float
    recommended_action: str
    suspected_release_id: str
    suspected_deployment_id: str
    suspected_work_item_ids: _containers.RepeatedScalarFieldContainer[str]
    evidence: _containers.RepeatedCompositeFieldContainer[RcaEvidenceRef]
    def __init__(self, suspected_cause: _Optional[str] = ..., confidence: _Optional[float] = ..., recommended_action: _Optional[str] = ..., suspected_release_id: _Optional[str] = ..., suspected_deployment_id: _Optional[str] = ..., suspected_work_item_ids: _Optional[_Iterable[str]] = ..., evidence: _Optional[_Iterable[_Union[RcaEvidenceRef, _Mapping]]] = ...) -> None: ...

class AnalyzeIncidentRequest(_message.Message):
    __slots__ = ("scope", "incident_id", "title", "severity", "classification", "signals", "changes", "deterministic", "environment", "suspected_release", "first_seen_at")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    INCIDENT_ID_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    SEVERITY_FIELD_NUMBER: _ClassVar[int]
    CLASSIFICATION_FIELD_NUMBER: _ClassVar[int]
    SIGNALS_FIELD_NUMBER: _ClassVar[int]
    CHANGES_FIELD_NUMBER: _ClassVar[int]
    DETERMINISTIC_FIELD_NUMBER: _ClassVar[int]
    ENVIRONMENT_FIELD_NUMBER: _ClassVar[int]
    SUSPECTED_RELEASE_FIELD_NUMBER: _ClassVar[int]
    FIRST_SEEN_AT_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    incident_id: str
    title: str
    severity: str
    classification: str
    signals: _containers.RepeatedCompositeFieldContainer[IncidentSignal]
    changes: _containers.RepeatedCompositeFieldContainer[IncidentChange]
    deterministic: DeterministicRca
    environment: str
    suspected_release: str
    first_seen_at: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., incident_id: _Optional[str] = ..., title: _Optional[str] = ..., severity: _Optional[str] = ..., classification: _Optional[str] = ..., signals: _Optional[_Iterable[_Union[IncidentSignal, _Mapping]]] = ..., changes: _Optional[_Iterable[_Union[IncidentChange, _Mapping]]] = ..., deterministic: _Optional[_Union[DeterministicRca, _Mapping]] = ..., environment: _Optional[str] = ..., suspected_release: _Optional[str] = ..., first_seen_at: _Optional[str] = ...) -> None: ...

class IncidentHypothesis(_message.Message):
    __slots__ = ("id", "statement", "confidence", "evidence_refs", "suspected_work_item_id", "suspected_change_ref", "category")
    ID_FIELD_NUMBER: _ClassVar[int]
    STATEMENT_FIELD_NUMBER: _ClassVar[int]
    CONFIDENCE_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_REFS_FIELD_NUMBER: _ClassVar[int]
    SUSPECTED_WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    SUSPECTED_CHANGE_REF_FIELD_NUMBER: _ClassVar[int]
    CATEGORY_FIELD_NUMBER: _ClassVar[int]
    id: str
    statement: str
    confidence: float
    evidence_refs: _containers.RepeatedScalarFieldContainer[str]
    suspected_work_item_id: str
    suspected_change_ref: str
    category: str
    def __init__(self, id: _Optional[str] = ..., statement: _Optional[str] = ..., confidence: _Optional[float] = ..., evidence_refs: _Optional[_Iterable[str]] = ..., suspected_work_item_id: _Optional[str] = ..., suspected_change_ref: _Optional[str] = ..., category: _Optional[str] = ...) -> None: ...

class IncidentAnalysis(_message.Message):
    __slots__ = ("hypotheses", "recommended_action", "decided_by", "agent_run_id", "summary", "notes")
    HYPOTHESES_FIELD_NUMBER: _ClassVar[int]
    RECOMMENDED_ACTION_FIELD_NUMBER: _ClassVar[int]
    DECIDED_BY_FIELD_NUMBER: _ClassVar[int]
    AGENT_RUN_ID_FIELD_NUMBER: _ClassVar[int]
    SUMMARY_FIELD_NUMBER: _ClassVar[int]
    NOTES_FIELD_NUMBER: _ClassVar[int]
    hypotheses: _containers.RepeatedCompositeFieldContainer[IncidentHypothesis]
    recommended_action: str
    decided_by: _common_pb2.DecidedBy
    agent_run_id: str
    summary: str
    notes: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, hypotheses: _Optional[_Iterable[_Union[IncidentHypothesis, _Mapping]]] = ..., recommended_action: _Optional[str] = ..., decided_by: _Optional[_Union[_common_pb2.DecidedBy, str]] = ..., agent_run_id: _Optional[str] = ..., summary: _Optional[str] = ..., notes: _Optional[_Iterable[str]] = ...) -> None: ...

class DecomposeBacklogRequest(_message.Message):
    __slots__ = ("scope", "work_item_id", "kind", "title", "description", "attachment_texts", "child_kind", "max_items", "existing_children")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_FIELD_NUMBER: _ClassVar[int]
    ATTACHMENT_TEXTS_FIELD_NUMBER: _ClassVar[int]
    CHILD_KIND_FIELD_NUMBER: _ClassVar[int]
    MAX_ITEMS_FIELD_NUMBER: _ClassVar[int]
    EXISTING_CHILDREN_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    work_item_id: str
    kind: str
    title: str
    description: str
    attachment_texts: _containers.RepeatedScalarFieldContainer[str]
    child_kind: str
    max_items: int
    existing_children: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., work_item_id: _Optional[str] = ..., kind: _Optional[str] = ..., title: _Optional[str] = ..., description: _Optional[str] = ..., attachment_texts: _Optional[_Iterable[str]] = ..., child_kind: _Optional[str] = ..., max_items: _Optional[int] = ..., existing_children: _Optional[_Iterable[str]] = ...) -> None: ...

class BacklogProposal(_message.Message):
    __slots__ = ("ref", "kind", "title", "description", "priority", "value_score", "acceptance_criteria", "depends_on", "rationale")
    REF_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_FIELD_NUMBER: _ClassVar[int]
    PRIORITY_FIELD_NUMBER: _ClassVar[int]
    VALUE_SCORE_FIELD_NUMBER: _ClassVar[int]
    ACCEPTANCE_CRITERIA_FIELD_NUMBER: _ClassVar[int]
    DEPENDS_ON_FIELD_NUMBER: _ClassVar[int]
    RATIONALE_FIELD_NUMBER: _ClassVar[int]
    ref: str
    kind: str
    title: str
    description: str
    priority: str
    value_score: float
    acceptance_criteria: _containers.RepeatedScalarFieldContainer[str]
    depends_on: _containers.RepeatedScalarFieldContainer[str]
    rationale: str
    def __init__(self, ref: _Optional[str] = ..., kind: _Optional[str] = ..., title: _Optional[str] = ..., description: _Optional[str] = ..., priority: _Optional[str] = ..., value_score: _Optional[float] = ..., acceptance_criteria: _Optional[_Iterable[str]] = ..., depends_on: _Optional[_Iterable[str]] = ..., rationale: _Optional[str] = ...) -> None: ...

class BacklogDecomposition(_message.Message):
    __slots__ = ("items", "decided_by", "agent_run_id", "notes")
    ITEMS_FIELD_NUMBER: _ClassVar[int]
    DECIDED_BY_FIELD_NUMBER: _ClassVar[int]
    AGENT_RUN_ID_FIELD_NUMBER: _ClassVar[int]
    NOTES_FIELD_NUMBER: _ClassVar[int]
    items: _containers.RepeatedCompositeFieldContainer[BacklogProposal]
    decided_by: _common_pb2.DecidedBy
    agent_run_id: str
    notes: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, items: _Optional[_Iterable[_Union[BacklogProposal, _Mapping]]] = ..., decided_by: _Optional[_Union[_common_pb2.DecidedBy, str]] = ..., agent_run_id: _Optional[str] = ..., notes: _Optional[_Iterable[str]] = ...) -> None: ...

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

class WorkingCheckpointRequest(_message.Message):
    __slots__ = ("scope", "task_id", "state", "label")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    STATE_FIELD_NUMBER: _ClassVar[int]
    LABEL_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    task_id: str
    state: _struct_pb2.Struct
    label: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., task_id: _Optional[str] = ..., state: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., label: _Optional[str] = ...) -> None: ...

class WorkingRestoreRequest(_message.Message):
    __slots__ = ("scope", "task_id", "seq")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    SEQ_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    task_id: str
    seq: int
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., task_id: _Optional[str] = ..., seq: _Optional[int] = ...) -> None: ...

class WorkingCheckpoint(_message.Message):
    __slots__ = ("found", "task_id", "memory_id", "version", "seq", "label", "state", "at", "source")
    FOUND_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    MEMORY_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    SEQ_FIELD_NUMBER: _ClassVar[int]
    LABEL_FIELD_NUMBER: _ClassVar[int]
    STATE_FIELD_NUMBER: _ClassVar[int]
    AT_FIELD_NUMBER: _ClassVar[int]
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    found: bool
    task_id: str
    memory_id: str
    version: int
    seq: int
    label: str
    state: _struct_pb2.Struct
    at: str
    source: str
    def __init__(self, found: _Optional[bool] = ..., task_id: _Optional[str] = ..., memory_id: _Optional[str] = ..., version: _Optional[int] = ..., seq: _Optional[int] = ..., label: _Optional[str] = ..., state: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., at: _Optional[str] = ..., source: _Optional[str] = ...) -> None: ...

class SourceChangedRequest(_message.Message):
    __slots__ = ("scope", "kind", "ref", "reason")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    REF_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    kind: str
    ref: str
    reason: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., kind: _Optional[str] = ..., ref: _Optional[str] = ..., reason: _Optional[str] = ...) -> None: ...

class SourceChangedResponse(_message.Message):
    __slots__ = ("checked", "consistent", "invalidated", "unavailable")
    CHECKED_FIELD_NUMBER: _ClassVar[int]
    CONSISTENT_FIELD_NUMBER: _ClassVar[int]
    INVALIDATED_FIELD_NUMBER: _ClassVar[int]
    UNAVAILABLE_FIELD_NUMBER: _ClassVar[int]
    checked: int
    consistent: _containers.RepeatedScalarFieldContainer[str]
    invalidated: _containers.RepeatedScalarFieldContainer[str]
    unavailable: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, checked: _Optional[int] = ..., consistent: _Optional[_Iterable[str]] = ..., invalidated: _Optional[_Iterable[str]] = ..., unavailable: _Optional[_Iterable[str]] = ...) -> None: ...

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
    __slots__ = ("contract", "profile", "token_budget", "instruction_delivery", "touched_paths", "tool_results", "current_turn", "memory_query")
    CONTRACT_FIELD_NUMBER: _ClassVar[int]
    PROFILE_FIELD_NUMBER: _ClassVar[int]
    TOKEN_BUDGET_FIELD_NUMBER: _ClassVar[int]
    INSTRUCTION_DELIVERY_FIELD_NUMBER: _ClassVar[int]
    TOUCHED_PATHS_FIELD_NUMBER: _ClassVar[int]
    TOOL_RESULTS_FIELD_NUMBER: _ClassVar[int]
    CURRENT_TURN_FIELD_NUMBER: _ClassVar[int]
    MEMORY_QUERY_FIELD_NUMBER: _ClassVar[int]
    contract: _common_pb2.TaskContract
    profile: str
    token_budget: int
    instruction_delivery: str
    touched_paths: _containers.RepeatedScalarFieldContainer[str]
    tool_results: _containers.RepeatedCompositeFieldContainer[ContextToolResult]
    current_turn: int
    memory_query: str
    def __init__(self, contract: _Optional[_Union[_common_pb2.TaskContract, _Mapping]] = ..., profile: _Optional[str] = ..., token_budget: _Optional[int] = ..., instruction_delivery: _Optional[str] = ..., touched_paths: _Optional[_Iterable[str]] = ..., tool_results: _Optional[_Iterable[_Union[ContextToolResult, _Mapping]]] = ..., current_turn: _Optional[int] = ..., memory_query: _Optional[str] = ...) -> None: ...

class ContextToolResult(_message.Message):
    __slots__ = ("call_id", "capability", "output", "turn", "failed", "evidence_ref", "summary")
    CALL_ID_FIELD_NUMBER: _ClassVar[int]
    CAPABILITY_FIELD_NUMBER: _ClassVar[int]
    OUTPUT_FIELD_NUMBER: _ClassVar[int]
    TURN_FIELD_NUMBER: _ClassVar[int]
    FAILED_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_REF_FIELD_NUMBER: _ClassVar[int]
    SUMMARY_FIELD_NUMBER: _ClassVar[int]
    call_id: str
    capability: str
    output: str
    turn: int
    failed: bool
    evidence_ref: str
    summary: str
    def __init__(self, call_id: _Optional[str] = ..., capability: _Optional[str] = ..., output: _Optional[str] = ..., turn: _Optional[int] = ..., failed: _Optional[bool] = ..., evidence_ref: _Optional[str] = ..., summary: _Optional[str] = ...) -> None: ...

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
    __slots__ = ("config", "task_ids", "trials", "revision", "se_memory", "memory_ablation")
    CONFIG_FIELD_NUMBER: _ClassVar[int]
    TASK_IDS_FIELD_NUMBER: _ClassVar[int]
    TRIALS_FIELD_NUMBER: _ClassVar[int]
    REVISION_FIELD_NUMBER: _ClassVar[int]
    SE_MEMORY_FIELD_NUMBER: _ClassVar[int]
    MEMORY_ABLATION_FIELD_NUMBER: _ClassVar[int]
    config: str
    task_ids: _containers.RepeatedScalarFieldContainer[str]
    trials: int
    revision: str
    se_memory: bool
    memory_ablation: bool
    def __init__(self, config: _Optional[str] = ..., task_ids: _Optional[_Iterable[str]] = ..., trials: _Optional[int] = ..., revision: _Optional[str] = ..., se_memory: _Optional[bool] = ..., memory_ablation: _Optional[bool] = ...) -> None: ...

class BenchmarkReport(_message.Message):
    __slots__ = ("report_id", "kpis", "report_ref")
    REPORT_ID_FIELD_NUMBER: _ClassVar[int]
    KPIS_FIELD_NUMBER: _ClassVar[int]
    REPORT_REF_FIELD_NUMBER: _ClassVar[int]
    report_id: str
    kpis: _struct_pb2.Struct
    report_ref: str
    def __init__(self, report_id: _Optional[str] = ..., kpis: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., report_ref: _Optional[str] = ...) -> None: ...

class ListBenchmarkReportsRequest(_message.Message):
    __slots__ = ("config", "limit", "include_simulated")
    CONFIG_FIELD_NUMBER: _ClassVar[int]
    LIMIT_FIELD_NUMBER: _ClassVar[int]
    INCLUDE_SIMULATED_FIELD_NUMBER: _ClassVar[int]
    config: str
    limit: int
    include_simulated: bool
    def __init__(self, config: _Optional[str] = ..., limit: _Optional[int] = ..., include_simulated: _Optional[bool] = ...) -> None: ...

class BenchmarkReportSummary(_message.Message):
    __slots__ = ("report_id", "config", "revision", "heldout", "simulated", "has_gate", "gate_exit_code", "created_at", "kpis", "learning")
    REPORT_ID_FIELD_NUMBER: _ClassVar[int]
    CONFIG_FIELD_NUMBER: _ClassVar[int]
    REVISION_FIELD_NUMBER: _ClassVar[int]
    HELDOUT_FIELD_NUMBER: _ClassVar[int]
    SIMULATED_FIELD_NUMBER: _ClassVar[int]
    HAS_GATE_FIELD_NUMBER: _ClassVar[int]
    GATE_EXIT_CODE_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_FIELD_NUMBER: _ClassVar[int]
    KPIS_FIELD_NUMBER: _ClassVar[int]
    LEARNING_FIELD_NUMBER: _ClassVar[int]
    report_id: str
    config: str
    revision: str
    heldout: bool
    simulated: bool
    has_gate: bool
    gate_exit_code: int
    created_at: str
    kpis: _struct_pb2.Struct
    learning: _struct_pb2.Struct
    def __init__(self, report_id: _Optional[str] = ..., config: _Optional[str] = ..., revision: _Optional[str] = ..., heldout: _Optional[bool] = ..., simulated: _Optional[bool] = ..., has_gate: _Optional[bool] = ..., gate_exit_code: _Optional[int] = ..., created_at: _Optional[str] = ..., kpis: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., learning: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ...) -> None: ...

class ListBenchmarkReportsResponse(_message.Message):
    __slots__ = ("reports",)
    REPORTS_FIELD_NUMBER: _ClassVar[int]
    reports: _containers.RepeatedCompositeFieldContainer[BenchmarkReportSummary]
    def __init__(self, reports: _Optional[_Iterable[_Union[BenchmarkReportSummary, _Mapping]]] = ...) -> None: ...

class GetBenchmarkReportRequest(_message.Message):
    __slots__ = ("report_id",)
    REPORT_ID_FIELD_NUMBER: _ClassVar[int]
    report_id: str
    def __init__(self, report_id: _Optional[str] = ...) -> None: ...

class BenchmarkReportDocument(_message.Message):
    __slots__ = ("report_id", "report", "has_gate", "gate_exit_code")
    REPORT_ID_FIELD_NUMBER: _ClassVar[int]
    REPORT_FIELD_NUMBER: _ClassVar[int]
    HAS_GATE_FIELD_NUMBER: _ClassVar[int]
    GATE_EXIT_CODE_FIELD_NUMBER: _ClassVar[int]
    report_id: str
    report: _struct_pb2.Struct
    has_gate: bool
    gate_exit_code: int
    def __init__(self, report_id: _Optional[str] = ..., report: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., has_gate: _Optional[bool] = ..., gate_exit_code: _Optional[int] = ...) -> None: ...

class CompareModelsRequest(_message.Message):
    __slots__ = ("configs", "run", "task_ids", "trials")
    CONFIGS_FIELD_NUMBER: _ClassVar[int]
    RUN_FIELD_NUMBER: _ClassVar[int]
    TASK_IDS_FIELD_NUMBER: _ClassVar[int]
    TRIALS_FIELD_NUMBER: _ClassVar[int]
    configs: _containers.RepeatedScalarFieldContainer[str]
    run: bool
    task_ids: _containers.RepeatedScalarFieldContainer[str]
    trials: int
    def __init__(self, configs: _Optional[_Iterable[str]] = ..., run: _Optional[bool] = ..., task_ids: _Optional[_Iterable[str]] = ..., trials: _Optional[int] = ...) -> None: ...

class ModelComparisonDocument(_message.Message):
    __slots__ = ("comparison", "router_weights")
    COMPARISON_FIELD_NUMBER: _ClassVar[int]
    ROUTER_WEIGHTS_FIELD_NUMBER: _ClassVar[int]
    comparison: _struct_pb2.Struct
    router_weights: _struct_pb2.Struct
    def __init__(self, comparison: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., router_weights: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ...) -> None: ...

class ActiveAdoptionRequest(_message.Message):
    __slots__ = ("scope", "target")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TARGET_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    target: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., target: _Optional[str] = ...) -> None: ...

class ActiveAdoption(_message.Message):
    __slots__ = ("found", "target", "version", "candidate_id", "kind", "payload", "adopted_at")
    FOUND_FIELD_NUMBER: _ClassVar[int]
    TARGET_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    CANDIDATE_ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    PAYLOAD_FIELD_NUMBER: _ClassVar[int]
    ADOPTED_AT_FIELD_NUMBER: _ClassVar[int]
    found: bool
    target: str
    version: int
    candidate_id: str
    kind: str
    payload: _struct_pb2.Struct
    adopted_at: str
    def __init__(self, found: _Optional[bool] = ..., target: _Optional[str] = ..., version: _Optional[int] = ..., candidate_id: _Optional[str] = ..., kind: _Optional[str] = ..., payload: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., adopted_at: _Optional[str] = ...) -> None: ...
