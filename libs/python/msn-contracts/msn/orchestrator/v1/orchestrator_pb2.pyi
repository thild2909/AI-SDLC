from google.protobuf import struct_pb2 as _struct_pb2
from msn.common.v1 import common_pb2 as _common_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class SubmitWorkItemRequest(_message.Message):
    __slots__ = ("scope", "work_item_id", "title", "description", "repo_ref", "base_commit", "touched_paths")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    DESCRIPTION_FIELD_NUMBER: _ClassVar[int]
    REPO_REF_FIELD_NUMBER: _ClassVar[int]
    BASE_COMMIT_FIELD_NUMBER: _ClassVar[int]
    TOUCHED_PATHS_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    work_item_id: str
    title: str
    description: str
    repo_ref: str
    base_commit: str
    touched_paths: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., work_item_id: _Optional[str] = ..., title: _Optional[str] = ..., description: _Optional[str] = ..., repo_ref: _Optional[str] = ..., base_commit: _Optional[str] = ..., touched_paths: _Optional[_Iterable[str]] = ...) -> None: ...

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
