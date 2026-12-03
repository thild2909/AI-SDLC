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

class AddDelegatedTaskRequest(_message.Message):
    __slots__ = ("scope", "work_item_id", "parent_task_id", "delegation_id", "role", "title", "ownership_paths", "side_effect_class", "depth", "budget", "idempotency_key", "requested_by")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    PARENT_TASK_ID_FIELD_NUMBER: _ClassVar[int]
    DELEGATION_ID_FIELD_NUMBER: _ClassVar[int]
    ROLE_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    OWNERSHIP_PATHS_FIELD_NUMBER: _ClassVar[int]
    SIDE_EFFECT_CLASS_FIELD_NUMBER: _ClassVar[int]
    DEPTH_FIELD_NUMBER: _ClassVar[int]
    BUDGET_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    REQUESTED_BY_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    work_item_id: str
    parent_task_id: str
    delegation_id: str
    role: str
    title: str
    ownership_paths: _containers.RepeatedScalarFieldContainer[str]
    side_effect_class: _common_pb2.SideEffectClass
    depth: int
    budget: _common_pb2.Budget
    idempotency_key: str
    requested_by: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., work_item_id: _Optional[str] = ..., parent_task_id: _Optional[str] = ..., delegation_id: _Optional[str] = ..., role: _Optional[str] = ..., title: _Optional[str] = ..., ownership_paths: _Optional[_Iterable[str]] = ..., side_effect_class: _Optional[_Union[_common_pb2.SideEffectClass, str]] = ..., depth: _Optional[int] = ..., budget: _Optional[_Union[_common_pb2.Budget, _Mapping]] = ..., idempotency_key: _Optional[str] = ..., requested_by: _Optional[str] = ...) -> None: ...

class AddDelegatedTaskResponse(_message.Message):
    __slots__ = ("task_id", "created")
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    CREATED_FIELD_NUMBER: _ClassVar[int]
    task_id: str
    created: bool
    def __init__(self, task_id: _Optional[str] = ..., created: _Optional[bool] = ...) -> None: ...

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

class ResultPullRequestRequest(_message.Message):
    __slots__ = ("scope", "work_item_id", "remote", "branch", "base_branch", "head_commit", "title", "body")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    REMOTE_FIELD_NUMBER: _ClassVar[int]
    BRANCH_FIELD_NUMBER: _ClassVar[int]
    BASE_BRANCH_FIELD_NUMBER: _ClassVar[int]
    HEAD_COMMIT_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    BODY_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    work_item_id: str
    remote: str
    branch: str
    base_branch: str
    head_commit: str
    title: str
    body: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., work_item_id: _Optional[str] = ..., remote: _Optional[str] = ..., branch: _Optional[str] = ..., base_branch: _Optional[str] = ..., head_commit: _Optional[str] = ..., title: _Optional[str] = ..., body: _Optional[str] = ...) -> None: ...

class ResultPullRequest(_message.Message):
    __slots__ = ("opened", "number", "url", "state", "repo", "created", "skipped_reason")
    OPENED_FIELD_NUMBER: _ClassVar[int]
    NUMBER_FIELD_NUMBER: _ClassVar[int]
    URL_FIELD_NUMBER: _ClassVar[int]
    STATE_FIELD_NUMBER: _ClassVar[int]
    REPO_FIELD_NUMBER: _ClassVar[int]
    CREATED_FIELD_NUMBER: _ClassVar[int]
    SKIPPED_REASON_FIELD_NUMBER: _ClassVar[int]
    opened: bool
    number: int
    url: str
    state: str
    repo: str
    created: bool
    skipped_reason: str
    def __init__(self, opened: _Optional[bool] = ..., number: _Optional[int] = ..., url: _Optional[str] = ..., state: _Optional[str] = ..., repo: _Optional[str] = ..., created: _Optional[bool] = ..., skipped_reason: _Optional[str] = ...) -> None: ...

class MergeResultPullRequestRequest(_message.Message):
    __slots__ = ("scope", "work_item_id", "repo", "number", "head_commit", "merge_method", "tier")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    REPO_FIELD_NUMBER: _ClassVar[int]
    NUMBER_FIELD_NUMBER: _ClassVar[int]
    HEAD_COMMIT_FIELD_NUMBER: _ClassVar[int]
    MERGE_METHOD_FIELD_NUMBER: _ClassVar[int]
    TIER_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    work_item_id: str
    repo: str
    number: int
    head_commit: str
    merge_method: str
    tier: _common_pb2.RiskTier
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., work_item_id: _Optional[str] = ..., repo: _Optional[str] = ..., number: _Optional[int] = ..., head_commit: _Optional[str] = ..., merge_method: _Optional[str] = ..., tier: _Optional[_Union[_common_pb2.RiskTier, str]] = ...) -> None: ...

class ResultPreviewRequest(_message.Message):
    __slots__ = ("scope", "work_item_id", "head_commit", "start")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    HEAD_COMMIT_FIELD_NUMBER: _ClassVar[int]
    START_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    work_item_id: str
    head_commit: str
    start: bool
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., work_item_id: _Optional[str] = ..., head_commit: _Optional[str] = ..., start: _Optional[bool] = ...) -> None: ...

class ResultPreviewResponse(_message.Message):
    __slots__ = ("configured", "can_run", "reason", "pending", "change_set_id", "commit", "preview_id", "status", "framework", "error", "logs", "url")
    CONFIGURED_FIELD_NUMBER: _ClassVar[int]
    CAN_RUN_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    PENDING_FIELD_NUMBER: _ClassVar[int]
    CHANGE_SET_ID_FIELD_NUMBER: _ClassVar[int]
    COMMIT_FIELD_NUMBER: _ClassVar[int]
    PREVIEW_ID_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    FRAMEWORK_FIELD_NUMBER: _ClassVar[int]
    ERROR_FIELD_NUMBER: _ClassVar[int]
    LOGS_FIELD_NUMBER: _ClassVar[int]
    URL_FIELD_NUMBER: _ClassVar[int]
    configured: bool
    can_run: bool
    reason: str
    pending: bool
    change_set_id: str
    commit: str
    preview_id: str
    status: str
    framework: str
    error: str
    logs: str
    url: str
    def __init__(self, configured: _Optional[bool] = ..., can_run: _Optional[bool] = ..., reason: _Optional[str] = ..., pending: _Optional[bool] = ..., change_set_id: _Optional[str] = ..., commit: _Optional[str] = ..., preview_id: _Optional[str] = ..., status: _Optional[str] = ..., framework: _Optional[str] = ..., error: _Optional[str] = ..., logs: _Optional[str] = ..., url: _Optional[str] = ...) -> None: ...

class MergeResultPullRequestResponse(_message.Message):
    __slots__ = ("merged", "already_merged", "sha", "merged_at", "merge_method", "skipped", "reason", "conflict", "number", "url", "repo")
    MERGED_FIELD_NUMBER: _ClassVar[int]
    ALREADY_MERGED_FIELD_NUMBER: _ClassVar[int]
    SHA_FIELD_NUMBER: _ClassVar[int]
    MERGED_AT_FIELD_NUMBER: _ClassVar[int]
    MERGE_METHOD_FIELD_NUMBER: _ClassVar[int]
    SKIPPED_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    CONFLICT_FIELD_NUMBER: _ClassVar[int]
    NUMBER_FIELD_NUMBER: _ClassVar[int]
    URL_FIELD_NUMBER: _ClassVar[int]
    REPO_FIELD_NUMBER: _ClassVar[int]
    merged: bool
    already_merged: bool
    sha: str
    merged_at: str
    merge_method: str
    skipped: bool
    reason: str
    conflict: bool
    number: int
    url: str
    repo: str
    def __init__(self, merged: _Optional[bool] = ..., already_merged: _Optional[bool] = ..., sha: _Optional[str] = ..., merged_at: _Optional[str] = ..., merge_method: _Optional[str] = ..., skipped: _Optional[bool] = ..., reason: _Optional[str] = ..., conflict: _Optional[bool] = ..., number: _Optional[int] = ..., url: _Optional[str] = ..., repo: _Optional[str] = ...) -> None: ...

class AskRequest(_message.Message):
    __slots__ = ("scope", "task_id", "question", "options", "recommended", "sla_minutes", "context")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    QUESTION_FIELD_NUMBER: _ClassVar[int]
    OPTIONS_FIELD_NUMBER: _ClassVar[int]
    RECOMMENDED_FIELD_NUMBER: _ClassVar[int]
    SLA_MINUTES_FIELD_NUMBER: _ClassVar[int]
    CONTEXT_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    task_id: str
    question: str
    options: _containers.RepeatedScalarFieldContainer[str]
    recommended: str
    sla_minutes: int
    context: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., task_id: _Optional[str] = ..., question: _Optional[str] = ..., options: _Optional[_Iterable[str]] = ..., recommended: _Optional[str] = ..., sla_minutes: _Optional[int] = ..., context: _Optional[str] = ...) -> None: ...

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

class ReleaseRunRef(_message.Message):
    __slots__ = ("tenant_id", "release_id", "deployment_id")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    RELEASE_ID_FIELD_NUMBER: _ClassVar[int]
    DEPLOYMENT_ID_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    release_id: str
    deployment_id: str
    def __init__(self, tenant_id: _Optional[str] = ..., release_id: _Optional[str] = ..., deployment_id: _Optional[str] = ...) -> None: ...

class ReleaseArtifact(_message.Message):
    __slots__ = ("name", "digest")
    NAME_FIELD_NUMBER: _ClassVar[int]
    DIGEST_FIELD_NUMBER: _ClassVar[int]
    name: str
    digest: str
    def __init__(self, name: _Optional[str] = ..., digest: _Optional[str] = ...) -> None: ...

class ReleaseWorkItem(_message.Message):
    __slots__ = ("work_item_id", "title", "tier", "status", "gates_passed", "reasons")
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    TIER_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    GATES_PASSED_FIELD_NUMBER: _ClassVar[int]
    REASONS_FIELD_NUMBER: _ClassVar[int]
    work_item_id: str
    title: str
    tier: str
    status: str
    gates_passed: bool
    reasons: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, work_item_id: _Optional[str] = ..., title: _Optional[str] = ..., tier: _Optional[str] = ..., status: _Optional[str] = ..., gates_passed: _Optional[bool] = ..., reasons: _Optional[_Iterable[str]] = ...) -> None: ...

class RollbackPlan(_message.Message):
    __slots__ = ("strategy", "to_release_id", "to_version", "artifacts", "steps", "previous_deployment_id")
    STRATEGY_FIELD_NUMBER: _ClassVar[int]
    TO_RELEASE_ID_FIELD_NUMBER: _ClassVar[int]
    TO_VERSION_FIELD_NUMBER: _ClassVar[int]
    ARTIFACTS_FIELD_NUMBER: _ClassVar[int]
    STEPS_FIELD_NUMBER: _ClassVar[int]
    PREVIOUS_DEPLOYMENT_ID_FIELD_NUMBER: _ClassVar[int]
    strategy: str
    to_release_id: str
    to_version: str
    artifacts: _containers.RepeatedCompositeFieldContainer[ReleaseArtifact]
    steps: _containers.RepeatedScalarFieldContainer[str]
    previous_deployment_id: str
    def __init__(self, strategy: _Optional[str] = ..., to_release_id: _Optional[str] = ..., to_version: _Optional[str] = ..., artifacts: _Optional[_Iterable[_Union[ReleaseArtifact, _Mapping]]] = ..., steps: _Optional[_Iterable[str]] = ..., previous_deployment_id: _Optional[str] = ...) -> None: ...

class ReleaseRunPlan(_message.Message):
    __slots__ = ("release_id", "version", "project_id", "deployment_id", "environment_id", "environment_name", "environment_kind", "production", "max_tier", "driver", "target_config", "artifacts", "work_items", "rollback_plan", "required_approvals", "ready", "blockers", "frozen_until", "release_status", "deployment_status")
    RELEASE_ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    PROJECT_ID_FIELD_NUMBER: _ClassVar[int]
    DEPLOYMENT_ID_FIELD_NUMBER: _ClassVar[int]
    ENVIRONMENT_ID_FIELD_NUMBER: _ClassVar[int]
    ENVIRONMENT_NAME_FIELD_NUMBER: _ClassVar[int]
    ENVIRONMENT_KIND_FIELD_NUMBER: _ClassVar[int]
    PRODUCTION_FIELD_NUMBER: _ClassVar[int]
    MAX_TIER_FIELD_NUMBER: _ClassVar[int]
    DRIVER_FIELD_NUMBER: _ClassVar[int]
    TARGET_CONFIG_FIELD_NUMBER: _ClassVar[int]
    ARTIFACTS_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEMS_FIELD_NUMBER: _ClassVar[int]
    ROLLBACK_PLAN_FIELD_NUMBER: _ClassVar[int]
    REQUIRED_APPROVALS_FIELD_NUMBER: _ClassVar[int]
    READY_FIELD_NUMBER: _ClassVar[int]
    BLOCKERS_FIELD_NUMBER: _ClassVar[int]
    FROZEN_UNTIL_FIELD_NUMBER: _ClassVar[int]
    RELEASE_STATUS_FIELD_NUMBER: _ClassVar[int]
    DEPLOYMENT_STATUS_FIELD_NUMBER: _ClassVar[int]
    release_id: str
    version: str
    project_id: str
    deployment_id: str
    environment_id: str
    environment_name: str
    environment_kind: str
    production: bool
    max_tier: str
    driver: str
    target_config: _struct_pb2.Struct
    artifacts: _containers.RepeatedCompositeFieldContainer[ReleaseArtifact]
    work_items: _containers.RepeatedCompositeFieldContainer[ReleaseWorkItem]
    rollback_plan: RollbackPlan
    required_approvals: int
    ready: bool
    blockers: _containers.RepeatedScalarFieldContainer[str]
    frozen_until: str
    release_status: str
    deployment_status: str
    def __init__(self, release_id: _Optional[str] = ..., version: _Optional[str] = ..., project_id: _Optional[str] = ..., deployment_id: _Optional[str] = ..., environment_id: _Optional[str] = ..., environment_name: _Optional[str] = ..., environment_kind: _Optional[str] = ..., production: _Optional[bool] = ..., max_tier: _Optional[str] = ..., driver: _Optional[str] = ..., target_config: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., artifacts: _Optional[_Iterable[_Union[ReleaseArtifact, _Mapping]]] = ..., work_items: _Optional[_Iterable[_Union[ReleaseWorkItem, _Mapping]]] = ..., rollback_plan: _Optional[_Union[RollbackPlan, _Mapping]] = ..., required_approvals: _Optional[int] = ..., ready: _Optional[bool] = ..., blockers: _Optional[_Iterable[str]] = ..., frozen_until: _Optional[str] = ..., release_status: _Optional[str] = ..., deployment_status: _Optional[str] = ...) -> None: ...

class ReleaseTransition(_message.Message):
    __slots__ = ("tenant_id", "release_id", "deployment_id", "to", "reason", "actor", "detail")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    RELEASE_ID_FIELD_NUMBER: _ClassVar[int]
    DEPLOYMENT_ID_FIELD_NUMBER: _ClassVar[int]
    TO_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    ACTOR_FIELD_NUMBER: _ClassVar[int]
    DETAIL_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    release_id: str
    deployment_id: str
    to: str
    reason: str
    actor: str
    detail: _struct_pb2.Struct
    def __init__(self, tenant_id: _Optional[str] = ..., release_id: _Optional[str] = ..., deployment_id: _Optional[str] = ..., to: _Optional[str] = ..., reason: _Optional[str] = ..., actor: _Optional[str] = ..., detail: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ...) -> None: ...

class ReleaseApprovalRef(_message.Message):
    __slots__ = ("inbox_item_id", "approval_id", "required_approvals", "auto_approved", "package_hash")
    INBOX_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    APPROVAL_ID_FIELD_NUMBER: _ClassVar[int]
    REQUIRED_APPROVALS_FIELD_NUMBER: _ClassVar[int]
    AUTO_APPROVED_FIELD_NUMBER: _ClassVar[int]
    PACKAGE_HASH_FIELD_NUMBER: _ClassVar[int]
    inbox_item_id: str
    approval_id: str
    required_approvals: int
    auto_approved: bool
    package_hash: str
    def __init__(self, inbox_item_id: _Optional[str] = ..., approval_id: _Optional[str] = ..., required_approvals: _Optional[int] = ..., auto_approved: _Optional[bool] = ..., package_hash: _Optional[str] = ...) -> None: ...

class ReleaseApprovalQuery(_message.Message):
    __slots__ = ("tenant_id", "approval_id")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    APPROVAL_ID_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    approval_id: str
    def __init__(self, tenant_id: _Optional[str] = ..., approval_id: _Optional[str] = ...) -> None: ...

class ReleaseApprovalStatus(_message.Message):
    __slots__ = ("decision", "approvers", "required_approvals", "rationale")
    DECISION_FIELD_NUMBER: _ClassVar[int]
    APPROVERS_FIELD_NUMBER: _ClassVar[int]
    REQUIRED_APPROVALS_FIELD_NUMBER: _ClassVar[int]
    RATIONALE_FIELD_NUMBER: _ClassVar[int]
    decision: str
    approvers: _containers.RepeatedScalarFieldContainer[str]
    required_approvals: int
    rationale: str
    def __init__(self, decision: _Optional[str] = ..., approvers: _Optional[_Iterable[str]] = ..., required_approvals: _Optional[int] = ..., rationale: _Optional[str] = ...) -> None: ...

class DeploymentLogLine(_message.Message):
    __slots__ = ("seq", "at", "stream", "line")
    SEQ_FIELD_NUMBER: _ClassVar[int]
    AT_FIELD_NUMBER: _ClassVar[int]
    STREAM_FIELD_NUMBER: _ClassVar[int]
    LINE_FIELD_NUMBER: _ClassVar[int]
    seq: int
    at: str
    stream: str
    line: str
    def __init__(self, seq: _Optional[int] = ..., at: _Optional[str] = ..., stream: _Optional[str] = ..., line: _Optional[str] = ...) -> None: ...

class DeploymentLogs(_message.Message):
    __slots__ = ("tenant_id", "deployment_id", "lines")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    DEPLOYMENT_ID_FIELD_NUMBER: _ClassVar[int]
    LINES_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    deployment_id: str
    lines: _containers.RepeatedCompositeFieldContainer[DeploymentLogLine]
    def __init__(self, tenant_id: _Optional[str] = ..., deployment_id: _Optional[str] = ..., lines: _Optional[_Iterable[_Union[DeploymentLogLine, _Mapping]]] = ...) -> None: ...

class ProductionEvidenceRequest(_message.Message):
    __slots__ = ("tenant_id", "deployment_id", "kind", "passed", "examined", "total", "observations", "summary")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    DEPLOYMENT_ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    PASSED_FIELD_NUMBER: _ClassVar[int]
    EXAMINED_FIELD_NUMBER: _ClassVar[int]
    TOTAL_FIELD_NUMBER: _ClassVar[int]
    OBSERVATIONS_FIELD_NUMBER: _ClassVar[int]
    SUMMARY_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    deployment_id: str
    kind: str
    passed: bool
    examined: int
    total: int
    observations: _struct_pb2.Struct
    summary: str
    def __init__(self, tenant_id: _Optional[str] = ..., deployment_id: _Optional[str] = ..., kind: _Optional[str] = ..., passed: _Optional[bool] = ..., examined: _Optional[int] = ..., total: _Optional[int] = ..., observations: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., summary: _Optional[str] = ...) -> None: ...

class ProductionEvidenceResult(_message.Message):
    __slots__ = ("evidence_id", "method", "work_item_ids", "evidence_version")
    EVIDENCE_ID_FIELD_NUMBER: _ClassVar[int]
    METHOD_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_IDS_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_VERSION_FIELD_NUMBER: _ClassVar[int]
    evidence_id: str
    method: str
    work_item_ids: _containers.RepeatedScalarFieldContainer[str]
    evidence_version: int
    def __init__(self, evidence_id: _Optional[str] = ..., method: _Optional[str] = ..., work_item_ids: _Optional[_Iterable[str]] = ..., evidence_version: _Optional[int] = ...) -> None: ...

class StartRollbackRequest(_message.Message):
    __slots__ = ("tenant_id", "release_id", "deployment_id", "trigger", "reason", "requested_by")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    RELEASE_ID_FIELD_NUMBER: _ClassVar[int]
    DEPLOYMENT_ID_FIELD_NUMBER: _ClassVar[int]
    TRIGGER_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    REQUESTED_BY_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    release_id: str
    deployment_id: str
    trigger: str
    reason: str
    requested_by: str
    def __init__(self, tenant_id: _Optional[str] = ..., release_id: _Optional[str] = ..., deployment_id: _Optional[str] = ..., trigger: _Optional[str] = ..., reason: _Optional[str] = ..., requested_by: _Optional[str] = ...) -> None: ...

class RollbackRun(_message.Message):
    __slots__ = ("rollback_id", "rollback_deployment_id", "plan", "driver", "target_config", "environment_id")
    ROLLBACK_ID_FIELD_NUMBER: _ClassVar[int]
    ROLLBACK_DEPLOYMENT_ID_FIELD_NUMBER: _ClassVar[int]
    PLAN_FIELD_NUMBER: _ClassVar[int]
    DRIVER_FIELD_NUMBER: _ClassVar[int]
    TARGET_CONFIG_FIELD_NUMBER: _ClassVar[int]
    ENVIRONMENT_ID_FIELD_NUMBER: _ClassVar[int]
    rollback_id: str
    rollback_deployment_id: str
    plan: RollbackPlan
    driver: str
    target_config: _struct_pb2.Struct
    environment_id: str
    def __init__(self, rollback_id: _Optional[str] = ..., rollback_deployment_id: _Optional[str] = ..., plan: _Optional[_Union[RollbackPlan, _Mapping]] = ..., driver: _Optional[str] = ..., target_config: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., environment_id: _Optional[str] = ...) -> None: ...

class FinishRollbackRequest(_message.Message):
    __slots__ = ("tenant_id", "rollback_id", "succeeded", "error")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    ROLLBACK_ID_FIELD_NUMBER: _ClassVar[int]
    SUCCEEDED_FIELD_NUMBER: _ClassVar[int]
    ERROR_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    rollback_id: str
    succeeded: bool
    error: str
    def __init__(self, tenant_id: _Optional[str] = ..., rollback_id: _Optional[str] = ..., succeeded: _Optional[bool] = ..., error: _Optional[str] = ...) -> None: ...

class FinalizeWorkItemsRequest(_message.Message):
    __slots__ = ("tenant_id", "deployment_id", "work_item_ids")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    DEPLOYMENT_ID_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_IDS_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    deployment_id: str
    work_item_ids: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, tenant_id: _Optional[str] = ..., deployment_id: _Optional[str] = ..., work_item_ids: _Optional[_Iterable[str]] = ...) -> None: ...

class WorkItemFinalization(_message.Message):
    __slots__ = ("work_item_id", "status", "reason")
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    work_item_id: str
    status: str
    reason: str
    def __init__(self, work_item_id: _Optional[str] = ..., status: _Optional[str] = ..., reason: _Optional[str] = ...) -> None: ...

class FinalizeWorkItemsResult(_message.Message):
    __slots__ = ("items",)
    ITEMS_FIELD_NUMBER: _ClassVar[int]
    items: _containers.RepeatedCompositeFieldContainer[WorkItemFinalization]
    def __init__(self, items: _Optional[_Iterable[_Union[WorkItemFinalization, _Mapping]]] = ...) -> None: ...
