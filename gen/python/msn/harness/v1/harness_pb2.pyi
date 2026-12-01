from google.protobuf import struct_pb2 as _struct_pb2
from msn.common.v1 import common_pb2 as _common_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf.internal import enum_type_wrapper as _enum_type_wrapper
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class Outcome(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    OUTCOME_UNSPECIFIED: _ClassVar[Outcome]
    OUTCOME_READY_FOR_VERIFICATION: _ClassVar[Outcome]
    OUTCOME_ESCALATED: _ClassVar[Outcome]
    OUTCOME_PAUSED: _ClassVar[Outcome]
    OUTCOME_REFUSED: _ClassVar[Outcome]
    OUTCOME_FAILED: _ClassVar[Outcome]
    OUTCOME_CANCELLED: _ClassVar[Outcome]
OUTCOME_UNSPECIFIED: Outcome
OUTCOME_READY_FOR_VERIFICATION: Outcome
OUTCOME_ESCALATED: Outcome
OUTCOME_PAUSED: Outcome
OUTCOME_REFUSED: Outcome
OUTCOME_FAILED: Outcome
OUTCOME_CANCELLED: Outcome

class StartTaskRequest(_message.Message):
    __slots__ = ("idempotency_key", "fencing_token", "contract", "adapter_hint", "sandbox_profile")
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    FENCING_TOKEN_FIELD_NUMBER: _ClassVar[int]
    CONTRACT_FIELD_NUMBER: _ClassVar[int]
    ADAPTER_HINT_FIELD_NUMBER: _ClassVar[int]
    SANDBOX_PROFILE_FIELD_NUMBER: _ClassVar[int]
    idempotency_key: str
    fencing_token: int
    contract: _common_pb2.TaskContract
    adapter_hint: str
    sandbox_profile: str
    def __init__(self, idempotency_key: _Optional[str] = ..., fencing_token: _Optional[int] = ..., contract: _Optional[_Union[_common_pb2.TaskContract, _Mapping]] = ..., adapter_hint: _Optional[str] = ..., sandbox_profile: _Optional[str] = ...) -> None: ...

class TaskSession(_message.Message):
    __slots__ = ("session_id", "task_id", "state", "fencing_token")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    STATE_FIELD_NUMBER: _ClassVar[int]
    FENCING_TOKEN_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    task_id: str
    state: str
    fencing_token: int
    def __init__(self, session_id: _Optional[str] = ..., task_id: _Optional[str] = ..., state: _Optional[str] = ..., fencing_token: _Optional[int] = ...) -> None: ...

class SessionRef(_message.Message):
    __slots__ = ("tenant_id", "session_id")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    session_id: str
    def __init__(self, tenant_id: _Optional[str] = ..., session_id: _Optional[str] = ...) -> None: ...

class SteerRequest(_message.Message):
    __slots__ = ("session", "message", "actor")
    SESSION_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_FIELD_NUMBER: _ClassVar[int]
    ACTOR_FIELD_NUMBER: _ClassVar[int]
    session: SessionRef
    message: str
    actor: str
    def __init__(self, session: _Optional[_Union[SessionRef, _Mapping]] = ..., message: _Optional[str] = ..., actor: _Optional[str] = ...) -> None: ...

class ResumeRequest(_message.Message):
    __slots__ = ("session", "checkpoint_id", "fencing_token")
    SESSION_FIELD_NUMBER: _ClassVar[int]
    CHECKPOINT_ID_FIELD_NUMBER: _ClassVar[int]
    FENCING_TOKEN_FIELD_NUMBER: _ClassVar[int]
    session: SessionRef
    checkpoint_id: str
    fencing_token: int
    def __init__(self, session: _Optional[_Union[SessionRef, _Mapping]] = ..., checkpoint_id: _Optional[str] = ..., fencing_token: _Optional[int] = ...) -> None: ...

class CancelRequest(_message.Message):
    __slots__ = ("session", "cause", "actor")
    SESSION_FIELD_NUMBER: _ClassVar[int]
    CAUSE_FIELD_NUMBER: _ClassVar[int]
    ACTOR_FIELD_NUMBER: _ClassVar[int]
    session: SessionRef
    cause: str
    actor: str
    def __init__(self, session: _Optional[_Union[SessionRef, _Mapping]] = ..., cause: _Optional[str] = ..., actor: _Optional[str] = ...) -> None: ...

class CheckpointRef(_message.Message):
    __slots__ = ("checkpoint_id", "workspace_fingerprint")
    CHECKPOINT_ID_FIELD_NUMBER: _ClassVar[int]
    WORKSPACE_FINGERPRINT_FIELD_NUMBER: _ClassVar[int]
    checkpoint_id: str
    workspace_fingerprint: str
    def __init__(self, checkpoint_id: _Optional[str] = ..., workspace_fingerprint: _Optional[str] = ...) -> None: ...

class Ack(_message.Message):
    __slots__ = ("ok", "error")
    OK_FIELD_NUMBER: _ClassVar[int]
    ERROR_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    error: _common_pb2.Error
    def __init__(self, ok: _Optional[bool] = ..., error: _Optional[_Union[_common_pb2.Error, _Mapping]] = ...) -> None: ...

class TaskSessionStatus(_message.Message):
    __slots__ = ("session_id", "state", "turn", "repair_loops", "spent", "last_checkpoint_id")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    STATE_FIELD_NUMBER: _ClassVar[int]
    TURN_FIELD_NUMBER: _ClassVar[int]
    REPAIR_LOOPS_FIELD_NUMBER: _ClassVar[int]
    SPENT_FIELD_NUMBER: _ClassVar[int]
    LAST_CHECKPOINT_ID_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    state: str
    turn: int
    repair_loops: int
    spent: _common_pb2.Budget
    last_checkpoint_id: str
    def __init__(self, session_id: _Optional[str] = ..., state: _Optional[str] = ..., turn: _Optional[int] = ..., repair_loops: _Optional[int] = ..., spent: _Optional[_Union[_common_pb2.Budget, _Mapping]] = ..., last_checkpoint_id: _Optional[str] = ...) -> None: ...

class HarnessEvent(_message.Message):
    __slots__ = ("seq", "session_id", "type", "data", "at")
    SEQ_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TYPE_FIELD_NUMBER: _ClassVar[int]
    DATA_FIELD_NUMBER: _ClassVar[int]
    AT_FIELD_NUMBER: _ClassVar[int]
    seq: int
    session_id: str
    type: str
    data: _struct_pb2.Struct
    at: str
    def __init__(self, seq: _Optional[int] = ..., session_id: _Optional[str] = ..., type: _Optional[str] = ..., data: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., at: _Optional[str] = ...) -> None: ...

class TaskOutcome(_message.Message):
    __slots__ = ("session_id", "outcome", "reason", "evidence_ids", "checkpoint_id", "inbox_item_id", "error", "usage", "attestation_digest", "head_commit", "diff_ref")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    OUTCOME_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_IDS_FIELD_NUMBER: _ClassVar[int]
    CHECKPOINT_ID_FIELD_NUMBER: _ClassVar[int]
    INBOX_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    ERROR_FIELD_NUMBER: _ClassVar[int]
    USAGE_FIELD_NUMBER: _ClassVar[int]
    ATTESTATION_DIGEST_FIELD_NUMBER: _ClassVar[int]
    HEAD_COMMIT_FIELD_NUMBER: _ClassVar[int]
    DIFF_REF_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    outcome: Outcome
    reason: str
    evidence_ids: _containers.RepeatedScalarFieldContainer[str]
    checkpoint_id: str
    inbox_item_id: str
    error: _common_pb2.Error
    usage: _common_pb2.Budget
    attestation_digest: str
    head_commit: str
    diff_ref: str
    def __init__(self, session_id: _Optional[str] = ..., outcome: _Optional[_Union[Outcome, str]] = ..., reason: _Optional[str] = ..., evidence_ids: _Optional[_Iterable[str]] = ..., checkpoint_id: _Optional[str] = ..., inbox_item_id: _Optional[str] = ..., error: _Optional[_Union[_common_pb2.Error, _Mapping]] = ..., usage: _Optional[_Union[_common_pb2.Budget, _Mapping]] = ..., attestation_digest: _Optional[str] = ..., head_commit: _Optional[str] = ..., diff_ref: _Optional[str] = ...) -> None: ...
