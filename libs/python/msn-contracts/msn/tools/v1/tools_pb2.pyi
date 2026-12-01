from google.protobuf import struct_pb2 as _struct_pb2
from msn.common.v1 import common_pb2 as _common_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class CatalogRequest(_message.Message):
    __slots__ = ("scope", "task_id", "enabled_toolsets", "include_health")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    ENABLED_TOOLSETS_FIELD_NUMBER: _ClassVar[int]
    INCLUDE_HEALTH_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    task_id: str
    enabled_toolsets: _containers.RepeatedScalarFieldContainer[str]
    include_health: bool
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., task_id: _Optional[str] = ..., enabled_toolsets: _Optional[_Iterable[str]] = ..., include_health: _Optional[bool] = ...) -> None: ...

class ToolDescriptor(_message.Message):
    __slots__ = ("tool_id", "capability", "version", "summary_for_agent", "input_schema", "effects", "side_effect_class", "toolset", "risk_level", "backend_health")
    TOOL_ID_FIELD_NUMBER: _ClassVar[int]
    CAPABILITY_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    SUMMARY_FOR_AGENT_FIELD_NUMBER: _ClassVar[int]
    INPUT_SCHEMA_FIELD_NUMBER: _ClassVar[int]
    EFFECTS_FIELD_NUMBER: _ClassVar[int]
    SIDE_EFFECT_CLASS_FIELD_NUMBER: _ClassVar[int]
    TOOLSET_FIELD_NUMBER: _ClassVar[int]
    RISK_LEVEL_FIELD_NUMBER: _ClassVar[int]
    BACKEND_HEALTH_FIELD_NUMBER: _ClassVar[int]
    tool_id: str
    capability: str
    version: str
    summary_for_agent: str
    input_schema: _struct_pb2.Struct
    effects: _containers.RepeatedScalarFieldContainer[str]
    side_effect_class: _common_pb2.SideEffectClass
    toolset: str
    risk_level: str
    backend_health: _containers.RepeatedCompositeFieldContainer[BackendHealth]
    def __init__(self, tool_id: _Optional[str] = ..., capability: _Optional[str] = ..., version: _Optional[str] = ..., summary_for_agent: _Optional[str] = ..., input_schema: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., effects: _Optional[_Iterable[str]] = ..., side_effect_class: _Optional[_Union[_common_pb2.SideEffectClass, str]] = ..., toolset: _Optional[str] = ..., risk_level: _Optional[str] = ..., backend_health: _Optional[_Iterable[_Union[BackendHealth, _Mapping]]] = ...) -> None: ...

class CatalogResponse(_message.Message):
    __slots__ = ("tools", "hidden_toolsets")
    TOOLS_FIELD_NUMBER: _ClassVar[int]
    HIDDEN_TOOLSETS_FIELD_NUMBER: _ClassVar[int]
    tools: _containers.RepeatedCompositeFieldContainer[ToolDescriptor]
    hidden_toolsets: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, tools: _Optional[_Iterable[_Union[ToolDescriptor, _Mapping]]] = ..., hidden_toolsets: _Optional[_Iterable[str]] = ...) -> None: ...

class InvokeRequest(_message.Message):
    __slots__ = ("scope", "task_id", "session_id", "agent_run_id", "capability", "args", "idempotency_key", "fencing_token", "policy_decision_id")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    AGENT_RUN_ID_FIELD_NUMBER: _ClassVar[int]
    CAPABILITY_FIELD_NUMBER: _ClassVar[int]
    ARGS_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    FENCING_TOKEN_FIELD_NUMBER: _ClassVar[int]
    POLICY_DECISION_ID_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    task_id: str
    session_id: str
    agent_run_id: str
    capability: str
    args: _struct_pb2.Struct
    idempotency_key: str
    fencing_token: int
    policy_decision_id: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., task_id: _Optional[str] = ..., session_id: _Optional[str] = ..., agent_run_id: _Optional[str] = ..., capability: _Optional[str] = ..., args: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., idempotency_key: _Optional[str] = ..., fencing_token: _Optional[int] = ..., policy_decision_id: _Optional[str] = ...) -> None: ...

class ReconcileRequest(_message.Message):
    __slots__ = ("scope", "idempotency_key")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    idempotency_key: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., idempotency_key: _Optional[str] = ...) -> None: ...

class ToolAttempt(_message.Message):
    __slots__ = ("backend", "ok", "code", "elapsed_ms", "skipped")
    BACKEND_FIELD_NUMBER: _ClassVar[int]
    OK_FIELD_NUMBER: _ClassVar[int]
    CODE_FIELD_NUMBER: _ClassVar[int]
    ELAPSED_MS_FIELD_NUMBER: _ClassVar[int]
    SKIPPED_FIELD_NUMBER: _ClassVar[int]
    backend: str
    ok: bool
    code: _common_pb2.ErrorCode
    elapsed_ms: int
    skipped: str
    def __init__(self, backend: _Optional[str] = ..., ok: _Optional[bool] = ..., code: _Optional[_Union[_common_pb2.ErrorCode, str]] = ..., elapsed_ms: _Optional[int] = ..., skipped: _Optional[str] = ...) -> None: ...

class ToolEnvelope(_message.Message):
    __slots__ = ("ok", "capability", "tool_id", "backend", "items", "trust", "attempts", "elapsed_ms", "error", "invocation_id", "policy_decision_id", "wrapped", "overflow_ref")
    OK_FIELD_NUMBER: _ClassVar[int]
    CAPABILITY_FIELD_NUMBER: _ClassVar[int]
    TOOL_ID_FIELD_NUMBER: _ClassVar[int]
    BACKEND_FIELD_NUMBER: _ClassVar[int]
    ITEMS_FIELD_NUMBER: _ClassVar[int]
    TRUST_FIELD_NUMBER: _ClassVar[int]
    ATTEMPTS_FIELD_NUMBER: _ClassVar[int]
    ELAPSED_MS_FIELD_NUMBER: _ClassVar[int]
    ERROR_FIELD_NUMBER: _ClassVar[int]
    INVOCATION_ID_FIELD_NUMBER: _ClassVar[int]
    POLICY_DECISION_ID_FIELD_NUMBER: _ClassVar[int]
    WRAPPED_FIELD_NUMBER: _ClassVar[int]
    OVERFLOW_REF_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    capability: str
    tool_id: str
    backend: str
    items: _containers.RepeatedCompositeFieldContainer[_struct_pb2.Struct]
    trust: _common_pb2.TrustLevel
    attempts: _containers.RepeatedCompositeFieldContainer[ToolAttempt]
    elapsed_ms: int
    error: _common_pb2.Error
    invocation_id: str
    policy_decision_id: str
    wrapped: str
    overflow_ref: str
    def __init__(self, ok: _Optional[bool] = ..., capability: _Optional[str] = ..., tool_id: _Optional[str] = ..., backend: _Optional[str] = ..., items: _Optional[_Iterable[_Union[_struct_pb2.Struct, _Mapping]]] = ..., trust: _Optional[_Union[_common_pb2.TrustLevel, str]] = ..., attempts: _Optional[_Iterable[_Union[ToolAttempt, _Mapping]]] = ..., elapsed_ms: _Optional[int] = ..., error: _Optional[_Union[_common_pb2.Error, _Mapping]] = ..., invocation_id: _Optional[str] = ..., policy_decision_id: _Optional[str] = ..., wrapped: _Optional[str] = ..., overflow_ref: _Optional[str] = ...) -> None: ...

class BackendHealth(_message.Message):
    __slots__ = ("backend", "status", "checked_at", "error_code", "detail", "item_count", "kind")
    BACKEND_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    CHECKED_AT_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    DETAIL_FIELD_NUMBER: _ClassVar[int]
    ITEM_COUNT_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    backend: str
    status: str
    checked_at: str
    error_code: str
    detail: str
    item_count: int
    kind: str
    def __init__(self, backend: _Optional[str] = ..., status: _Optional[str] = ..., checked_at: _Optional[str] = ..., error_code: _Optional[str] = ..., detail: _Optional[str] = ..., item_count: _Optional[int] = ..., kind: _Optional[str] = ...) -> None: ...
