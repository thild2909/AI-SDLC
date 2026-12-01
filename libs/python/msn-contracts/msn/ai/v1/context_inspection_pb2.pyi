from google.protobuf import struct_pb2 as _struct_pb2
from msn.common.v1 import common_pb2 as _common_pb2
from msn.ai.v1 import ai_pb2 as _ai_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class PreviewContextRequest(_message.Message):
    __slots__ = ("contract", "task_type", "draft_template", "token_budget", "instruction_delivery", "touched_paths", "persist", "requested_by", "run_id")
    CONTRACT_FIELD_NUMBER: _ClassVar[int]
    TASK_TYPE_FIELD_NUMBER: _ClassVar[int]
    DRAFT_TEMPLATE_FIELD_NUMBER: _ClassVar[int]
    TOKEN_BUDGET_FIELD_NUMBER: _ClassVar[int]
    INSTRUCTION_DELIVERY_FIELD_NUMBER: _ClassVar[int]
    TOUCHED_PATHS_FIELD_NUMBER: _ClassVar[int]
    PERSIST_FIELD_NUMBER: _ClassVar[int]
    REQUESTED_BY_FIELD_NUMBER: _ClassVar[int]
    RUN_ID_FIELD_NUMBER: _ClassVar[int]
    contract: _common_pb2.TaskContract
    task_type: str
    draft_template: _struct_pb2.Struct
    token_budget: int
    instruction_delivery: str
    touched_paths: _containers.RepeatedScalarFieldContainer[str]
    persist: bool
    requested_by: str
    run_id: str
    def __init__(self, contract: _Optional[_Union[_common_pb2.TaskContract, _Mapping]] = ..., task_type: _Optional[str] = ..., draft_template: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., token_budget: _Optional[int] = ..., instruction_delivery: _Optional[str] = ..., touched_paths: _Optional[_Iterable[str]] = ..., persist: _Optional[bool] = ..., requested_by: _Optional[str] = ..., run_id: _Optional[str] = ...) -> None: ...

class ContextPreview(_message.Message):
    __slots__ = ("manifest", "package")
    MANIFEST_FIELD_NUMBER: _ClassVar[int]
    PACKAGE_FIELD_NUMBER: _ClassVar[int]
    manifest: _struct_pb2.Struct
    package: _ai_pb2.ContextPackage
    def __init__(self, manifest: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., package: _Optional[_Union[_ai_pb2.ContextPackage, _Mapping]] = ...) -> None: ...

class ValidateTemplateRequest(_message.Message):
    __slots__ = ("template",)
    TEMPLATE_FIELD_NUMBER: _ClassVar[int]
    template: _struct_pb2.Struct
    def __init__(self, template: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ...) -> None: ...

class ValidateTemplateResponse(_message.Message):
    __slots__ = ("ok", "errors", "template")
    OK_FIELD_NUMBER: _ClassVar[int]
    ERRORS_FIELD_NUMBER: _ClassVar[int]
    TEMPLATE_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    errors: _containers.RepeatedScalarFieldContainer[str]
    template: _struct_pb2.Struct
    def __init__(self, ok: _Optional[bool] = ..., errors: _Optional[_Iterable[str]] = ..., template: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ...) -> None: ...
