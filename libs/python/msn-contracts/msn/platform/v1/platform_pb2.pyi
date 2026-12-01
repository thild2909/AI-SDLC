from google.protobuf import struct_pb2 as _struct_pb2
from msn.common.v1 import common_pb2 as _common_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class PolicyRequest(_message.Message):
    __slots__ = ("phase", "scope", "session_id", "task_id", "autonomy", "risk_tier", "capability", "action", "resource", "args", "effects", "side_effect_class", "allowed_capabilities", "content")
    PHASE_FIELD_NUMBER: _ClassVar[int]
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    AUTONOMY_FIELD_NUMBER: _ClassVar[int]
    RISK_TIER_FIELD_NUMBER: _ClassVar[int]
    CAPABILITY_FIELD_NUMBER: _ClassVar[int]
    ACTION_FIELD_NUMBER: _ClassVar[int]
    RESOURCE_FIELD_NUMBER: _ClassVar[int]
    ARGS_FIELD_NUMBER: _ClassVar[int]
    EFFECTS_FIELD_NUMBER: _ClassVar[int]
    SIDE_EFFECT_CLASS_FIELD_NUMBER: _ClassVar[int]
    ALLOWED_CAPABILITIES_FIELD_NUMBER: _ClassVar[int]
    CONTENT_FIELD_NUMBER: _ClassVar[int]
    phase: str
    scope: _common_pb2.TenantScope
    session_id: str
    task_id: str
    autonomy: _common_pb2.AutonomyLevel
    risk_tier: _common_pb2.RiskTier
    capability: str
    action: str
    resource: str
    args: _struct_pb2.Struct
    effects: _containers.RepeatedScalarFieldContainer[str]
    side_effect_class: _common_pb2.SideEffectClass
    allowed_capabilities: _containers.RepeatedScalarFieldContainer[str]
    content: str
    def __init__(self, phase: _Optional[str] = ..., scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., session_id: _Optional[str] = ..., task_id: _Optional[str] = ..., autonomy: _Optional[_Union[_common_pb2.AutonomyLevel, str]] = ..., risk_tier: _Optional[_Union[_common_pb2.RiskTier, str]] = ..., capability: _Optional[str] = ..., action: _Optional[str] = ..., resource: _Optional[str] = ..., args: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., effects: _Optional[_Iterable[str]] = ..., side_effect_class: _Optional[_Union[_common_pb2.SideEffectClass, str]] = ..., allowed_capabilities: _Optional[_Iterable[str]] = ..., content: _Optional[str] = ...) -> None: ...

class PolicyDecision(_message.Message):
    __slots__ = ("decision_id", "verdict", "decided_by", "deciding_policies", "reason", "labels", "risk_score", "transformed_content", "bundle_version")
    DECISION_ID_FIELD_NUMBER: _ClassVar[int]
    VERDICT_FIELD_NUMBER: _ClassVar[int]
    DECIDED_BY_FIELD_NUMBER: _ClassVar[int]
    DECIDING_POLICIES_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    LABELS_FIELD_NUMBER: _ClassVar[int]
    RISK_SCORE_FIELD_NUMBER: _ClassVar[int]
    TRANSFORMED_CONTENT_FIELD_NUMBER: _ClassVar[int]
    BUNDLE_VERSION_FIELD_NUMBER: _ClassVar[int]
    decision_id: str
    verdict: str
    decided_by: _common_pb2.DecidedBy
    deciding_policies: _containers.RepeatedScalarFieldContainer[str]
    reason: str
    labels: _containers.RepeatedScalarFieldContainer[str]
    risk_score: float
    transformed_content: str
    bundle_version: str
    def __init__(self, decision_id: _Optional[str] = ..., verdict: _Optional[str] = ..., decided_by: _Optional[_Union[_common_pb2.DecidedBy, str]] = ..., deciding_policies: _Optional[_Iterable[str]] = ..., reason: _Optional[str] = ..., labels: _Optional[_Iterable[str]] = ..., risk_score: _Optional[float] = ..., transformed_content: _Optional[str] = ..., bundle_version: _Optional[str] = ...) -> None: ...

class ResolveAskRequest(_message.Message):
    __slots__ = ("tenant_id", "decision_id", "approved", "approver")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    DECISION_ID_FIELD_NUMBER: _ClassVar[int]
    APPROVED_FIELD_NUMBER: _ClassVar[int]
    APPROVER_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    decision_id: str
    approved: bool
    approver: str
    def __init__(self, tenant_id: _Optional[str] = ..., decision_id: _Optional[str] = ..., approved: _Optional[bool] = ..., approver: _Optional[str] = ...) -> None: ...

class RecordEvidenceRequest(_message.Message):
    __slots__ = ("scope", "evidence")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    evidence: _struct_pb2.Struct
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., evidence: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ...) -> None: ...

class EvidenceRef(_message.Message):
    __slots__ = ("evidence_id", "evidence_version")
    EVIDENCE_ID_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_VERSION_FIELD_NUMBER: _ClassVar[int]
    evidence_id: str
    evidence_version: int
    def __init__(self, evidence_id: _Optional[str] = ..., evidence_version: _Optional[int] = ...) -> None: ...

class BindRequest(_message.Message):
    __slots__ = ("scope", "evidence_id", "target_kind", "target_id", "role")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_ID_FIELD_NUMBER: _ClassVar[int]
    TARGET_KIND_FIELD_NUMBER: _ClassVar[int]
    TARGET_ID_FIELD_NUMBER: _ClassVar[int]
    ROLE_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    evidence_id: str
    target_kind: str
    target_id: str
    role: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., evidence_id: _Optional[str] = ..., target_kind: _Optional[str] = ..., target_id: _Optional[str] = ..., role: _Optional[str] = ...) -> None: ...

class GatesRequest(_message.Message):
    __slots__ = ("scope", "task_id", "work_item_id", "tier", "gates")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    TIER_FIELD_NUMBER: _ClassVar[int]
    GATES_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    task_id: str
    work_item_id: str
    tier: _common_pb2.RiskTier
    gates: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., task_id: _Optional[str] = ..., work_item_id: _Optional[str] = ..., tier: _Optional[_Union[_common_pb2.RiskTier, str]] = ..., gates: _Optional[_Iterable[str]] = ...) -> None: ...

class GateResult(_message.Message):
    __slots__ = ("gate", "status", "proof_level", "reasons", "evidence_ids")
    GATE_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    PROOF_LEVEL_FIELD_NUMBER: _ClassVar[int]
    REASONS_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_IDS_FIELD_NUMBER: _ClassVar[int]
    gate: str
    status: str
    proof_level: _common_pb2.ProofLevel
    reasons: _containers.RepeatedScalarFieldContainer[str]
    evidence_ids: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, gate: _Optional[str] = ..., status: _Optional[str] = ..., proof_level: _Optional[_Union[_common_pb2.ProofLevel, str]] = ..., reasons: _Optional[_Iterable[str]] = ..., evidence_ids: _Optional[_Iterable[str]] = ...) -> None: ...

class GatesResult(_message.Message):
    __slots__ = ("gates", "all_passed", "summary_hash")
    GATES_FIELD_NUMBER: _ClassVar[int]
    ALL_PASSED_FIELD_NUMBER: _ClassVar[int]
    SUMMARY_HASH_FIELD_NUMBER: _ClassVar[int]
    gates: _containers.RepeatedCompositeFieldContainer[GateResult]
    all_passed: bool
    summary_hash: str
    def __init__(self, gates: _Optional[_Iterable[_Union[GateResult, _Mapping]]] = ..., all_passed: _Optional[bool] = ..., summary_hash: _Optional[str] = ...) -> None: ...

class BundleRequest(_message.Message):
    __slots__ = ("scope", "task_id")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    task_id: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., task_id: _Optional[str] = ...) -> None: ...

class PresignRequest(_message.Message):
    __slots__ = ("scope", "sha256", "content_type", "size")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    SHA256_FIELD_NUMBER: _ClassVar[int]
    CONTENT_TYPE_FIELD_NUMBER: _ClassVar[int]
    SIZE_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    sha256: str
    content_type: str
    size: int
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., sha256: _Optional[str] = ..., content_type: _Optional[str] = ..., size: _Optional[int] = ...) -> None: ...

class PresignResponse(_message.Message):
    __slots__ = ("upload_url", "headers", "artifact_ref")
    class HeadersEntry(_message.Message):
        __slots__ = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: str
        value: str
        def __init__(self, key: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...
    UPLOAD_URL_FIELD_NUMBER: _ClassVar[int]
    HEADERS_FIELD_NUMBER: _ClassVar[int]
    ARTIFACT_REF_FIELD_NUMBER: _ClassVar[int]
    upload_url: str
    headers: _containers.ScalarMap[str, str]
    artifact_ref: str
    def __init__(self, upload_url: _Optional[str] = ..., headers: _Optional[_Mapping[str, str]] = ..., artifact_ref: _Optional[str] = ...) -> None: ...

class WorkItemRef(_message.Message):
    __slots__ = ("tenant_id", "work_item_id")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    work_item_id: str
    def __init__(self, tenant_id: _Optional[str] = ..., work_item_id: _Optional[str] = ...) -> None: ...

class WorkItemTransition(_message.Message):
    __slots__ = ("ref", "to", "actor_kind", "reason")
    REF_FIELD_NUMBER: _ClassVar[int]
    TO_FIELD_NUMBER: _ClassVar[int]
    ACTOR_KIND_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    ref: WorkItemRef
    to: str
    actor_kind: str
    reason: str
    def __init__(self, ref: _Optional[_Union[WorkItemRef, _Mapping]] = ..., to: _Optional[str] = ..., actor_kind: _Optional[str] = ..., reason: _Optional[str] = ...) -> None: ...

class UpsertPlanRequest(_message.Message):
    __slots__ = ("scope", "work_item_id", "descriptor")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTOR_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    work_item_id: str
    descriptor: _struct_pb2.Struct
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., work_item_id: _Optional[str] = ..., descriptor: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ...) -> None: ...

class TaskTransition(_message.Message):
    __slots__ = ("tenant_id", "task_id", "to", "actor_kind", "reason", "fencing_token", "gate_summary_hash")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    TO_FIELD_NUMBER: _ClassVar[int]
    ACTOR_KIND_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    FENCING_TOKEN_FIELD_NUMBER: _ClassVar[int]
    GATE_SUMMARY_HASH_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    task_id: str
    to: str
    actor_kind: str
    reason: str
    fencing_token: int
    gate_summary_hash: str
    def __init__(self, tenant_id: _Optional[str] = ..., task_id: _Optional[str] = ..., to: _Optional[str] = ..., actor_kind: _Optional[str] = ..., reason: _Optional[str] = ..., fencing_token: _Optional[int] = ..., gate_summary_hash: _Optional[str] = ...) -> None: ...

class ClaimTaskRequest(_message.Message):
    __slots__ = ("tenant_id", "task_id", "holder", "ttl_sec")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    HOLDER_FIELD_NUMBER: _ClassVar[int]
    TTL_SEC_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    task_id: str
    holder: str
    ttl_sec: int
    def __init__(self, tenant_id: _Optional[str] = ..., task_id: _Optional[str] = ..., holder: _Optional[str] = ..., ttl_sec: _Optional[int] = ...) -> None: ...

class ClaimTaskResponse(_message.Message):
    __slots__ = ("granted", "fencing_token", "expires_at")
    GRANTED_FIELD_NUMBER: _ClassVar[int]
    FENCING_TOKEN_FIELD_NUMBER: _ClassVar[int]
    EXPIRES_AT_FIELD_NUMBER: _ClassVar[int]
    granted: bool
    fencing_token: int
    expires_at: str
    def __init__(self, granted: _Optional[bool] = ..., fencing_token: _Optional[int] = ..., expires_at: _Optional[str] = ...) -> None: ...

class ValidateFencingRequest(_message.Message):
    __slots__ = ("tenant_id", "task_id", "fencing_token")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    FENCING_TOKEN_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    task_id: str
    fencing_token: int
    def __init__(self, tenant_id: _Optional[str] = ..., task_id: _Optional[str] = ..., fencing_token: _Optional[int] = ...) -> None: ...

class ValidateFencingResponse(_message.Message):
    __slots__ = ("valid",)
    VALID_FIELD_NUMBER: _ClassVar[int]
    valid: bool
    def __init__(self, valid: _Optional[bool] = ...) -> None: ...

class AskRequest(_message.Message):
    __slots__ = ("scope", "task_id", "question", "options", "recommended", "sla_minutes")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    QUESTION_FIELD_NUMBER: _ClassVar[int]
    OPTIONS_FIELD_NUMBER: _ClassVar[int]
    RECOMMENDED_FIELD_NUMBER: _ClassVar[int]
    SLA_MINUTES_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    task_id: str
    question: str
    options: _containers.RepeatedScalarFieldContainer[str]
    recommended: str
    sla_minutes: int
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., task_id: _Optional[str] = ..., question: _Optional[str] = ..., options: _Optional[_Iterable[str]] = ..., recommended: _Optional[str] = ..., sla_minutes: _Optional[int] = ...) -> None: ...

class ApprovalRequest(_message.Message):
    __slots__ = ("scope", "task_id", "work_item_id", "action", "side_effect_class", "package", "sla_minutes")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    ACTION_FIELD_NUMBER: _ClassVar[int]
    SIDE_EFFECT_CLASS_FIELD_NUMBER: _ClassVar[int]
    PACKAGE_FIELD_NUMBER: _ClassVar[int]
    SLA_MINUTES_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    task_id: str
    work_item_id: str
    action: str
    side_effect_class: _common_pb2.SideEffectClass
    package: _struct_pb2.Struct
    sla_minutes: int
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., task_id: _Optional[str] = ..., work_item_id: _Optional[str] = ..., action: _Optional[str] = ..., side_effect_class: _Optional[_Union[_common_pb2.SideEffectClass, str]] = ..., package: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., sla_minutes: _Optional[int] = ...) -> None: ...

class EscalateRequest(_message.Message):
    __slots__ = ("scope", "task_id", "reason", "diagnosis")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    DIAGNOSIS_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    task_id: str
    reason: str
    diagnosis: _struct_pb2.Struct
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., task_id: _Optional[str] = ..., reason: _Optional[str] = ..., diagnosis: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ...) -> None: ...

class InboxItemRef(_message.Message):
    __slots__ = ("inbox_item_id",)
    INBOX_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    inbox_item_id: str
    def __init__(self, inbox_item_id: _Optional[str] = ...) -> None: ...
