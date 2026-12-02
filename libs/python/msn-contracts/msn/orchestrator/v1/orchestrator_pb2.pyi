from google.protobuf import struct_pb2 as _struct_pb2
from msn.common.v1 import common_pb2 as _common_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class SubmitWorkItemRequest(_message.Message):
    __slots__ = ("scope", "work_item_id", "title", "description", "repo_ref", "base_commit", "touched_paths", "rework")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_FIELD_NUMBER: _ClassVar[int]
    REPO_REF_FIELD_NUMBER: _ClassVar[int]
    BASE_COMMIT_FIELD_NUMBER: _ClassVar[int]
    TOUCHED_PATHS_FIELD_NUMBER: _ClassVar[int]
    REWORK_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    work_item_id: str
    title: str
    description: str
    repo_ref: str
    base_commit: str
    touched_paths: _containers.RepeatedScalarFieldContainer[str]
    rework: ReworkRequest
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., work_item_id: _Optional[str] = ..., title: _Optional[str] = ..., description: _Optional[str] = ..., repo_ref: _Optional[str] = ..., base_commit: _Optional[str] = ..., touched_paths: _Optional[_Iterable[str]] = ..., rework: _Optional[_Union[ReworkRequest, _Mapping]] = ...) -> None: ...

class ReworkRequest(_message.Message):
    __slots__ = ("round", "from_status", "feedback", "requested_by")
    ROUND_FIELD_NUMBER: _ClassVar[int]
    FROM_STATUS_FIELD_NUMBER: _ClassVar[int]
    FEEDBACK_FIELD_NUMBER: _ClassVar[int]
    REQUESTED_BY_FIELD_NUMBER: _ClassVar[int]
    round: int
    from_status: str
    feedback: str
    requested_by: str
    def __init__(self, round: _Optional[int] = ..., from_status: _Optional[str] = ..., feedback: _Optional[str] = ..., requested_by: _Optional[str] = ...) -> None: ...

class WorkflowRef(_message.Message):
    __slots__ = ("tenant_id", "workflow_id", "run_id")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    WORKFLOW_ID_FIELD_NUMBER: _ClassVar[int]
    RUN_ID_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    workflow_id: str
    run_id: str
    def __init__(self, tenant_id: _Optional[str] = ..., workflow_id: _Optional[str] = ..., run_id: _Optional[str] = ...) -> None: ...

class SignalRequest(_message.Message):
    __slots__ = ("ref", "name", "payload", "actor")
    REF_FIELD_NUMBER: _ClassVar[int]
    NAME_FIELD_NUMBER: _ClassVar[int]
    PAYLOAD_FIELD_NUMBER: _ClassVar[int]
    ACTOR_FIELD_NUMBER: _ClassVar[int]
    ref: WorkflowRef
    name: str
    payload: _struct_pb2.Struct
    actor: str
    def __init__(self, ref: _Optional[_Union[WorkflowRef, _Mapping]] = ..., name: _Optional[str] = ..., payload: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., actor: _Optional[str] = ...) -> None: ...

class WorkflowState(_message.Message):
    __slots__ = ("ref", "phase", "status", "detail", "pending_signals")
    REF_FIELD_NUMBER: _ClassVar[int]
    PHASE_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    DETAIL_FIELD_NUMBER: _ClassVar[int]
    PENDING_SIGNALS_FIELD_NUMBER: _ClassVar[int]
    ref: WorkflowRef
    phase: str
    status: str
    detail: _struct_pb2.Struct
    pending_signals: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, ref: _Optional[_Union[WorkflowRef, _Mapping]] = ..., phase: _Optional[str] = ..., status: _Optional[str] = ..., detail: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., pending_signals: _Optional[_Iterable[str]] = ...) -> None: ...

class StartReleaseRequest(_message.Message):
    __slots__ = ("scope", "release_id", "deployment_id")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    RELEASE_ID_FIELD_NUMBER: _ClassVar[int]
    DEPLOYMENT_ID_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    release_id: str
    deployment_id: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., release_id: _Optional[str] = ..., deployment_id: _Optional[str] = ...) -> None: ...

class RollbackReleaseRequest(_message.Message):
    __slots__ = ("scope", "release_id", "deployment_id", "reason", "actor")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    RELEASE_ID_FIELD_NUMBER: _ClassVar[int]
    DEPLOYMENT_ID_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    ACTOR_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    release_id: str
    deployment_id: str
    reason: str
    actor: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., release_id: _Optional[str] = ..., deployment_id: _Optional[str] = ..., reason: _Optional[str] = ..., actor: _Optional[str] = ...) -> None: ...

class StartProjectRequest(_message.Message):
    __slots__ = ("scope", "run_id", "epic_work_item_id", "title", "request", "mode", "budget")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    RUN_ID_FIELD_NUMBER: _ClassVar[int]
    EPIC_WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    REQUEST_FIELD_NUMBER: _ClassVar[int]
    MODE_FIELD_NUMBER: _ClassVar[int]
    BUDGET_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    run_id: str
    epic_work_item_id: str
    title: str
    request: str
    mode: str
    budget: _struct_pb2.Struct
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., run_id: _Optional[str] = ..., epic_work_item_id: _Optional[str] = ..., title: _Optional[str] = ..., request: _Optional[str] = ..., mode: _Optional[str] = ..., budget: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ...) -> None: ...

class DelegateTaskRequest(_message.Message):
    __slots__ = ("scope", "work_item_id", "parent_task_id", "parent_fencing_token", "idempotency_key", "role", "goal", "ownership_paths", "side_effect_class", "child_contract", "requested_by", "reason")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    PARENT_TASK_ID_FIELD_NUMBER: _ClassVar[int]
    PARENT_FENCING_TOKEN_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    ROLE_FIELD_NUMBER: _ClassVar[int]
    GOAL_FIELD_NUMBER: _ClassVar[int]
    OWNERSHIP_PATHS_FIELD_NUMBER: _ClassVar[int]
    SIDE_EFFECT_CLASS_FIELD_NUMBER: _ClassVar[int]
    CHILD_CONTRACT_FIELD_NUMBER: _ClassVar[int]
    REQUESTED_BY_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    work_item_id: str
    parent_task_id: str
    parent_fencing_token: int
    idempotency_key: str
    role: str
    goal: str
    ownership_paths: _containers.RepeatedScalarFieldContainer[str]
    side_effect_class: str
    child_contract: _common_pb2.TaskContract
    requested_by: str
    reason: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., work_item_id: _Optional[str] = ..., parent_task_id: _Optional[str] = ..., parent_fencing_token: _Optional[int] = ..., idempotency_key: _Optional[str] = ..., role: _Optional[str] = ..., goal: _Optional[str] = ..., ownership_paths: _Optional[_Iterable[str]] = ..., side_effect_class: _Optional[str] = ..., child_contract: _Optional[_Union[_common_pb2.TaskContract, _Mapping]] = ..., requested_by: _Optional[str] = ..., reason: _Optional[str] = ...) -> None: ...

class DelegateTaskResponse(_message.Message):
    __slots__ = ("accepted", "delegation_id", "child_task_id", "reason", "depth", "budget")
    ACCEPTED_FIELD_NUMBER: _ClassVar[int]
    DELEGATION_ID_FIELD_NUMBER: _ClassVar[int]
    CHILD_TASK_ID_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    DEPTH_FIELD_NUMBER: _ClassVar[int]
    BUDGET_FIELD_NUMBER: _ClassVar[int]
    accepted: bool
    delegation_id: str
    child_task_id: str
    reason: str
    depth: int
    budget: _common_pb2.Budget
    def __init__(self, accepted: _Optional[bool] = ..., delegation_id: _Optional[str] = ..., child_task_id: _Optional[str] = ..., reason: _Optional[str] = ..., depth: _Optional[int] = ..., budget: _Optional[_Union[_common_pb2.Budget, _Mapping]] = ...) -> None: ...

class DelegationRef(_message.Message):
    __slots__ = ("tenant_id", "work_item_id", "delegation_id")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    DELEGATION_ID_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    work_item_id: str
    delegation_id: str
    def __init__(self, tenant_id: _Optional[str] = ..., work_item_id: _Optional[str] = ..., delegation_id: _Optional[str] = ...) -> None: ...

class Delegation(_message.Message):
    __slots__ = ("delegation_id", "parent_task_id", "child_task_id", "status", "role", "summary", "evidence_ids", "head_commit", "output_json", "reason", "depth", "session_id")
    DELEGATION_ID_FIELD_NUMBER: _ClassVar[int]
    PARENT_TASK_ID_FIELD_NUMBER: _ClassVar[int]
    CHILD_TASK_ID_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    ROLE_FIELD_NUMBER: _ClassVar[int]
    SUMMARY_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_IDS_FIELD_NUMBER: _ClassVar[int]
    HEAD_COMMIT_FIELD_NUMBER: _ClassVar[int]
    OUTPUT_JSON_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    DEPTH_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    delegation_id: str
    parent_task_id: str
    child_task_id: str
    status: str
    role: str
    summary: str
    evidence_ids: _containers.RepeatedScalarFieldContainer[str]
    head_commit: str
    output_json: str
    reason: str
    depth: int
    session_id: str
    def __init__(self, delegation_id: _Optional[str] = ..., parent_task_id: _Optional[str] = ..., child_task_id: _Optional[str] = ..., status: _Optional[str] = ..., role: _Optional[str] = ..., summary: _Optional[str] = ..., evidence_ids: _Optional[_Iterable[str]] = ..., head_commit: _Optional[str] = ..., output_json: _Optional[str] = ..., reason: _Optional[str] = ..., depth: _Optional[int] = ..., session_id: _Optional[str] = ...) -> None: ...

class CancelDelegationRequest(_message.Message):
    __slots__ = ("ref", "actor", "reason")
    REF_FIELD_NUMBER: _ClassVar[int]
    ACTOR_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    ref: DelegationRef
    actor: str
    reason: str
    def __init__(self, ref: _Optional[_Union[DelegationRef, _Mapping]] = ..., actor: _Optional[str] = ..., reason: _Optional[str] = ...) -> None: ...
