import datetime

from google.protobuf import struct_pb2 as _struct_pb2
from google.protobuf import timestamp_pb2 as _timestamp_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf.internal import enum_type_wrapper as _enum_type_wrapper
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class RiskTier(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    RISK_TIER_UNSPECIFIED: _ClassVar[RiskTier]
    RISK_TIER_T0: _ClassVar[RiskTier]
    RISK_TIER_T1: _ClassVar[RiskTier]
    RISK_TIER_T2: _ClassVar[RiskTier]
    RISK_TIER_T3: _ClassVar[RiskTier]
    RISK_TIER_T4: _ClassVar[RiskTier]

class AutonomyLevel(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    AUTONOMY_LEVEL_UNSPECIFIED: _ClassVar[AutonomyLevel]
    AUTONOMY_LEVEL_L0: _ClassVar[AutonomyLevel]
    AUTONOMY_LEVEL_L1: _ClassVar[AutonomyLevel]
    AUTONOMY_LEVEL_L2: _ClassVar[AutonomyLevel]
    AUTONOMY_LEVEL_L3: _ClassVar[AutonomyLevel]
    AUTONOMY_LEVEL_L4: _ClassVar[AutonomyLevel]

class SideEffectClass(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    SIDE_EFFECT_CLASS_UNSPECIFIED: _ClassVar[SideEffectClass]
    SIDE_EFFECT_CLASS_SE0: _ClassVar[SideEffectClass]
    SIDE_EFFECT_CLASS_SE1: _ClassVar[SideEffectClass]
    SIDE_EFFECT_CLASS_SE2: _ClassVar[SideEffectClass]
    SIDE_EFFECT_CLASS_SE3: _ClassVar[SideEffectClass]
    SIDE_EFFECT_CLASS_SE4: _ClassVar[SideEffectClass]

class ProofLevel(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    PROOF_LEVEL_UNSPECIFIED: _ClassVar[ProofLevel]
    PROOF_LEVEL_P0: _ClassVar[ProofLevel]
    PROOF_LEVEL_P1: _ClassVar[ProofLevel]
    PROOF_LEVEL_P2: _ClassVar[ProofLevel]
    PROOF_LEVEL_P3: _ClassVar[ProofLevel]
    PROOF_LEVEL_P4: _ClassVar[ProofLevel]

class TrustLevel(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    TRUST_LEVEL_UNSPECIFIED: _ClassVar[TrustLevel]
    TRUST_LEVEL_SYSTEM: _ClassVar[TrustLevel]
    TRUST_LEVEL_APPROVED: _ClassVar[TrustLevel]
    TRUST_LEVEL_INTERNAL: _ClassVar[TrustLevel]
    TRUST_LEVEL_UNTRUSTED: _ClassVar[TrustLevel]

class DecidedBy(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    DECIDED_BY_UNSPECIFIED: _ClassVar[DecidedBy]
    DECIDED_BY_RULE: _ClassVar[DecidedBy]
    DECIDED_BY_MODEL: _ClassVar[DecidedBy]
    DECIDED_BY_HUMAN: _ClassVar[DecidedBy]
    DECIDED_BY_SYSTEM: _ClassVar[DecidedBy]

class AgentRole(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    AGENT_ROLE_UNSPECIFIED: _ClassVar[AgentRole]
    AGENT_ROLE_PRODUCT: _ClassVar[AgentRole]
    AGENT_ROLE_BA: _ClassVar[AgentRole]
    AGENT_ROLE_ARCHITECT: _ClassVar[AgentRole]
    AGENT_ROLE_PLANNER: _ClassVar[AgentRole]
    AGENT_ROLE_DEVELOPER: _ClassVar[AgentRole]
    AGENT_ROLE_QA: _ClassVar[AgentRole]
    AGENT_ROLE_SECURITY: _ClassVar[AgentRole]
    AGENT_ROLE_DEVOPS: _ClassVar[AgentRole]
    AGENT_ROLE_REVIEWER: _ClassVar[AgentRole]
    AGENT_ROLE_VERIFIER: _ClassVar[AgentRole]
    AGENT_ROLE_DOCS: _ClassVar[AgentRole]
    AGENT_ROLE_RELEASE: _ClassVar[AgentRole]
    AGENT_ROLE_ORCHESTRATOR: _ClassVar[AgentRole]
    AGENT_ROLE_DESIGNER: _ClassVar[AgentRole]
    AGENT_ROLE_DATABASE: _ClassVar[AgentRole]
    AGENT_ROLE_FRONTEND: _ClassVar[AgentRole]
    AGENT_ROLE_BACKEND: _ClassVar[AgentRole]
    AGENT_ROLE_MONITORING: _ClassVar[AgentRole]
    AGENT_ROLE_AI_ENGINEER: _ClassVar[AgentRole]
    AGENT_ROLE_INTEGRATION: _ClassVar[AgentRole]
    AGENT_ROLE_COMPLIANCE: _ClassVar[AgentRole]
    AGENT_ROLE_TEST_PLANNER: _ClassVar[AgentRole]
    AGENT_ROLE_ESTIMATOR: _ClassVar[AgentRole]
    AGENT_ROLE_SUPERVISOR: _ClassVar[AgentRole]

class ErrorCode(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    ERROR_CODE_UNSPECIFIED: _ClassVar[ErrorCode]
    ERROR_CODE_TIMEOUT: _ClassVar[ErrorCode]
    ERROR_CODE_UPSTREAM_TRANSIENT: _ClassVar[ErrorCode]
    ERROR_CODE_UPSTREAM_BROKEN: _ClassVar[ErrorCode]
    ERROR_CODE_PERMISSION_DENIED: _ClassVar[ErrorCode]
    ERROR_CODE_POLICY_DENY: _ClassVar[ErrorCode]
    ERROR_CODE_NEED_LOGIN: _ClassVar[ErrorCode]
    ERROR_CODE_BAD_INPUT: _ClassVar[ErrorCode]
    ERROR_CODE_NOT_FOUND: _ClassVar[ErrorCode]
    ERROR_CODE_RATE_LIMITED: _ClassVar[ErrorCode]
    ERROR_CODE_PLATFORM_BLOCKED: _ClassVar[ErrorCode]
    ERROR_CODE_BUSY: _ClassVar[ErrorCode]
    ERROR_CODE_CONFLICT: _ClassVar[ErrorCode]
    ERROR_CODE_CONSENT_REQUIRED: _ClassVar[ErrorCode]
    ERROR_CODE_APPROVAL_REQUIRED: _ClassVar[ErrorCode]
    ERROR_CODE_BUDGET_EXHAUSTED: _ClassVar[ErrorCode]
    ERROR_CODE_SANDBOX_NOT_ATTESTED: _ClassVar[ErrorCode]
    ERROR_CODE_STALE_FENCING_TOKEN: _ClassVar[ErrorCode]
    ERROR_CODE_BLOCKED_SPEC: _ClassVar[ErrorCode]
    ERROR_CODE_INTERNAL: _ClassVar[ErrorCode]
RISK_TIER_UNSPECIFIED: RiskTier
RISK_TIER_T0: RiskTier
RISK_TIER_T1: RiskTier
RISK_TIER_T2: RiskTier
RISK_TIER_T3: RiskTier
RISK_TIER_T4: RiskTier
AUTONOMY_LEVEL_UNSPECIFIED: AutonomyLevel
AUTONOMY_LEVEL_L0: AutonomyLevel
AUTONOMY_LEVEL_L1: AutonomyLevel
AUTONOMY_LEVEL_L2: AutonomyLevel
AUTONOMY_LEVEL_L3: AutonomyLevel
AUTONOMY_LEVEL_L4: AutonomyLevel
SIDE_EFFECT_CLASS_UNSPECIFIED: SideEffectClass
SIDE_EFFECT_CLASS_SE0: SideEffectClass
SIDE_EFFECT_CLASS_SE1: SideEffectClass
SIDE_EFFECT_CLASS_SE2: SideEffectClass
SIDE_EFFECT_CLASS_SE3: SideEffectClass
SIDE_EFFECT_CLASS_SE4: SideEffectClass
PROOF_LEVEL_UNSPECIFIED: ProofLevel
PROOF_LEVEL_P0: ProofLevel
PROOF_LEVEL_P1: ProofLevel
PROOF_LEVEL_P2: ProofLevel
PROOF_LEVEL_P3: ProofLevel
PROOF_LEVEL_P4: ProofLevel
TRUST_LEVEL_UNSPECIFIED: TrustLevel
TRUST_LEVEL_SYSTEM: TrustLevel
TRUST_LEVEL_APPROVED: TrustLevel
TRUST_LEVEL_INTERNAL: TrustLevel
TRUST_LEVEL_UNTRUSTED: TrustLevel
DECIDED_BY_UNSPECIFIED: DecidedBy
DECIDED_BY_RULE: DecidedBy
DECIDED_BY_MODEL: DecidedBy
DECIDED_BY_HUMAN: DecidedBy
DECIDED_BY_SYSTEM: DecidedBy
AGENT_ROLE_UNSPECIFIED: AgentRole
AGENT_ROLE_PRODUCT: AgentRole
AGENT_ROLE_BA: AgentRole
AGENT_ROLE_ARCHITECT: AgentRole
AGENT_ROLE_PLANNER: AgentRole
AGENT_ROLE_DEVELOPER: AgentRole
AGENT_ROLE_QA: AgentRole
AGENT_ROLE_SECURITY: AgentRole
AGENT_ROLE_DEVOPS: AgentRole
AGENT_ROLE_REVIEWER: AgentRole
AGENT_ROLE_VERIFIER: AgentRole
AGENT_ROLE_DOCS: AgentRole
AGENT_ROLE_RELEASE: AgentRole
AGENT_ROLE_ORCHESTRATOR: AgentRole
AGENT_ROLE_DESIGNER: AgentRole
AGENT_ROLE_DATABASE: AgentRole
AGENT_ROLE_FRONTEND: AgentRole
AGENT_ROLE_BACKEND: AgentRole
AGENT_ROLE_MONITORING: AgentRole
AGENT_ROLE_AI_ENGINEER: AgentRole
AGENT_ROLE_INTEGRATION: AgentRole
AGENT_ROLE_COMPLIANCE: AgentRole
AGENT_ROLE_TEST_PLANNER: AgentRole
AGENT_ROLE_ESTIMATOR: AgentRole
AGENT_ROLE_SUPERVISOR: AgentRole
ERROR_CODE_UNSPECIFIED: ErrorCode
ERROR_CODE_TIMEOUT: ErrorCode
ERROR_CODE_UPSTREAM_TRANSIENT: ErrorCode
ERROR_CODE_UPSTREAM_BROKEN: ErrorCode
ERROR_CODE_PERMISSION_DENIED: ErrorCode
ERROR_CODE_POLICY_DENY: ErrorCode
ERROR_CODE_NEED_LOGIN: ErrorCode
ERROR_CODE_BAD_INPUT: ErrorCode
ERROR_CODE_NOT_FOUND: ErrorCode
ERROR_CODE_RATE_LIMITED: ErrorCode
ERROR_CODE_PLATFORM_BLOCKED: ErrorCode
ERROR_CODE_BUSY: ErrorCode
ERROR_CODE_CONFLICT: ErrorCode
ERROR_CODE_CONSENT_REQUIRED: ErrorCode
ERROR_CODE_APPROVAL_REQUIRED: ErrorCode
ERROR_CODE_BUDGET_EXHAUSTED: ErrorCode
ERROR_CODE_SANDBOX_NOT_ATTESTED: ErrorCode
ERROR_CODE_STALE_FENCING_TOKEN: ErrorCode
ERROR_CODE_BLOCKED_SPEC: ErrorCode
ERROR_CODE_INTERNAL: ErrorCode

class Error(_message.Message):
    __slots__ = ("code", "message", "hint", "retryable")
    CODE_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_FIELD_NUMBER: _ClassVar[int]
    HINT_FIELD_NUMBER: _ClassVar[int]
    RETRYABLE_FIELD_NUMBER: _ClassVar[int]
    code: ErrorCode
    message: str
    hint: str
    retryable: bool
    def __init__(self, code: _Optional[_Union[ErrorCode, str]] = ..., message: _Optional[str] = ..., hint: _Optional[str] = ..., retryable: _Optional[bool] = ...) -> None: ...

class TenantScope(_message.Message):
    __slots__ = ("tenant_id", "project_id", "principal", "role")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    PROJECT_ID_FIELD_NUMBER: _ClassVar[int]
    PRINCIPAL_FIELD_NUMBER: _ClassVar[int]
    ROLE_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    project_id: str
    principal: str
    role: AgentRole
    def __init__(self, tenant_id: _Optional[str] = ..., project_id: _Optional[str] = ..., principal: _Optional[str] = ..., role: _Optional[_Union[AgentRole, str]] = ...) -> None: ...

class Budget(_message.Message):
    __slots__ = ("tokens", "usd", "wall_clock_sec", "tool_calls", "repair_loops")
    TOKENS_FIELD_NUMBER: _ClassVar[int]
    USD_FIELD_NUMBER: _ClassVar[int]
    WALL_CLOCK_SEC_FIELD_NUMBER: _ClassVar[int]
    TOOL_CALLS_FIELD_NUMBER: _ClassVar[int]
    REPAIR_LOOPS_FIELD_NUMBER: _ClassVar[int]
    tokens: int
    usd: float
    wall_clock_sec: int
    tool_calls: int
    repair_loops: int
    def __init__(self, tokens: _Optional[int] = ..., usd: _Optional[float] = ..., wall_clock_sec: _Optional[int] = ..., tool_calls: _Optional[int] = ..., repair_loops: _Optional[int] = ...) -> None: ...

class AcceptanceCriterion(_message.Message):
    __slots__ = ("ac_id", "statement", "given", "when", "then", "verification_methods", "min_proof_level")
    AC_ID_FIELD_NUMBER: _ClassVar[int]
    STATEMENT_FIELD_NUMBER: _ClassVar[int]
    GIVEN_FIELD_NUMBER: _ClassVar[int]
    WHEN_FIELD_NUMBER: _ClassVar[int]
    THEN_FIELD_NUMBER: _ClassVar[int]
    VERIFICATION_METHODS_FIELD_NUMBER: _ClassVar[int]
    MIN_PROOF_LEVEL_FIELD_NUMBER: _ClassVar[int]
    ac_id: str
    statement: str
    given: str
    when: str
    then: str
    verification_methods: _containers.RepeatedScalarFieldContainer[str]
    min_proof_level: ProofLevel
    def __init__(self, ac_id: _Optional[str] = ..., statement: _Optional[str] = ..., given: _Optional[str] = ..., when: _Optional[str] = ..., then: _Optional[str] = ..., verification_methods: _Optional[_Iterable[str]] = ..., min_proof_level: _Optional[_Union[ProofLevel, str]] = ...) -> None: ...

class TaskContract(_message.Message):
    __slots__ = ("task_id", "work_item_id", "scope", "role", "goal", "spec_id", "spec_version", "acceptance", "non_goals", "protected_paths", "ownership_paths", "allowed_capabilities", "forbidden_actions", "risk_tier", "autonomy", "budget", "memory_profile", "context_profile", "required_checks", "entropy_thresholds", "no_open_unknowns_above", "escalation_sla_minutes", "contract_hash", "repo_ref", "base_commit")
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    ROLE_FIELD_NUMBER: _ClassVar[int]
    GOAL_FIELD_NUMBER: _ClassVar[int]
    SPEC_ID_FIELD_NUMBER: _ClassVar[int]
    SPEC_VERSION_FIELD_NUMBER: _ClassVar[int]
    ACCEPTANCE_FIELD_NUMBER: _ClassVar[int]
    NON_GOALS_FIELD_NUMBER: _ClassVar[int]
    PROTECTED_PATHS_FIELD_NUMBER: _ClassVar[int]
    OWNERSHIP_PATHS_FIELD_NUMBER: _ClassVar[int]
    ALLOWED_CAPABILITIES_FIELD_NUMBER: _ClassVar[int]
    FORBIDDEN_ACTIONS_FIELD_NUMBER: _ClassVar[int]
    RISK_TIER_FIELD_NUMBER: _ClassVar[int]
    AUTONOMY_FIELD_NUMBER: _ClassVar[int]
    BUDGET_FIELD_NUMBER: _ClassVar[int]
    MEMORY_PROFILE_FIELD_NUMBER: _ClassVar[int]
    CONTEXT_PROFILE_FIELD_NUMBER: _ClassVar[int]
    REQUIRED_CHECKS_FIELD_NUMBER: _ClassVar[int]
    ENTROPY_THRESHOLDS_FIELD_NUMBER: _ClassVar[int]
    NO_OPEN_UNKNOWNS_ABOVE_FIELD_NUMBER: _ClassVar[int]
    ESCALATION_SLA_MINUTES_FIELD_NUMBER: _ClassVar[int]
    CONTRACT_HASH_FIELD_NUMBER: _ClassVar[int]
    REPO_REF_FIELD_NUMBER: _ClassVar[int]
    BASE_COMMIT_FIELD_NUMBER: _ClassVar[int]
    task_id: str
    work_item_id: str
    scope: TenantScope
    role: AgentRole
    goal: str
    spec_id: str
    spec_version: int
    acceptance: _containers.RepeatedCompositeFieldContainer[AcceptanceCriterion]
    non_goals: _containers.RepeatedScalarFieldContainer[str]
    protected_paths: _containers.RepeatedScalarFieldContainer[str]
    ownership_paths: _containers.RepeatedScalarFieldContainer[str]
    allowed_capabilities: _containers.RepeatedScalarFieldContainer[str]
    forbidden_actions: _containers.RepeatedScalarFieldContainer[str]
    risk_tier: RiskTier
    autonomy: AutonomyLevel
    budget: Budget
    memory_profile: str
    context_profile: str
    required_checks: _containers.RepeatedScalarFieldContainer[str]
    entropy_thresholds: _struct_pb2.Struct
    no_open_unknowns_above: str
    escalation_sla_minutes: int
    contract_hash: str
    repo_ref: str
    base_commit: str
    def __init__(self, task_id: _Optional[str] = ..., work_item_id: _Optional[str] = ..., scope: _Optional[_Union[TenantScope, _Mapping]] = ..., role: _Optional[_Union[AgentRole, str]] = ..., goal: _Optional[str] = ..., spec_id: _Optional[str] = ..., spec_version: _Optional[int] = ..., acceptance: _Optional[_Iterable[_Union[AcceptanceCriterion, _Mapping]]] = ..., non_goals: _Optional[_Iterable[str]] = ..., protected_paths: _Optional[_Iterable[str]] = ..., ownership_paths: _Optional[_Iterable[str]] = ..., allowed_capabilities: _Optional[_Iterable[str]] = ..., forbidden_actions: _Optional[_Iterable[str]] = ..., risk_tier: _Optional[_Union[RiskTier, str]] = ..., autonomy: _Optional[_Union[AutonomyLevel, str]] = ..., budget: _Optional[_Union[Budget, _Mapping]] = ..., memory_profile: _Optional[str] = ..., context_profile: _Optional[str] = ..., required_checks: _Optional[_Iterable[str]] = ..., entropy_thresholds: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., no_open_unknowns_above: _Optional[str] = ..., escalation_sla_minutes: _Optional[int] = ..., contract_hash: _Optional[str] = ..., repo_ref: _Optional[str] = ..., base_commit: _Optional[str] = ...) -> None: ...

class EventEnvelope(_message.Message):
    __slots__ = ("event_id", "event_type", "event_version", "tenant_id", "project_id", "work_item_id", "task_id", "execution_id", "actor", "occurred_at", "correlation_id", "causation_id", "idempotency_key", "payload", "schema_ref", "prev_hash", "entry_hash")
    EVENT_ID_FIELD_NUMBER: _ClassVar[int]
    EVENT_TYPE_FIELD_NUMBER: _ClassVar[int]
    EVENT_VERSION_FIELD_NUMBER: _ClassVar[int]
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    PROJECT_ID_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    EXECUTION_ID_FIELD_NUMBER: _ClassVar[int]
    ACTOR_FIELD_NUMBER: _ClassVar[int]
    OCCURRED_AT_FIELD_NUMBER: _ClassVar[int]
    CORRELATION_ID_FIELD_NUMBER: _ClassVar[int]
    CAUSATION_ID_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    PAYLOAD_FIELD_NUMBER: _ClassVar[int]
    SCHEMA_REF_FIELD_NUMBER: _ClassVar[int]
    PREV_HASH_FIELD_NUMBER: _ClassVar[int]
    ENTRY_HASH_FIELD_NUMBER: _ClassVar[int]
    event_id: str
    event_type: str
    event_version: int
    tenant_id: str
    project_id: str
    work_item_id: str
    task_id: str
    execution_id: str
    actor: str
    occurred_at: _timestamp_pb2.Timestamp
    correlation_id: str
    causation_id: str
    idempotency_key: str
    payload: _struct_pb2.Struct
    schema_ref: str
    prev_hash: str
    entry_hash: str
    def __init__(self, event_id: _Optional[str] = ..., event_type: _Optional[str] = ..., event_version: _Optional[int] = ..., tenant_id: _Optional[str] = ..., project_id: _Optional[str] = ..., work_item_id: _Optional[str] = ..., task_id: _Optional[str] = ..., execution_id: _Optional[str] = ..., actor: _Optional[str] = ..., occurred_at: _Optional[_Union[datetime.datetime, _timestamp_pb2.Timestamp, _Mapping]] = ..., correlation_id: _Optional[str] = ..., causation_id: _Optional[str] = ..., idempotency_key: _Optional[str] = ..., payload: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., schema_ref: _Optional[str] = ..., prev_hash: _Optional[str] = ..., entry_hash: _Optional[str] = ...) -> None: ...
