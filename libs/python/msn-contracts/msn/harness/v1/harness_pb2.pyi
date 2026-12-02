from google.protobuf import struct_pb2 as _struct_pb2
from msn.common.v1 import common_pb2 as _common_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf.internal import enum_type_wrapper as _enum_type_wrapper
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class MemoryMode(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    MEMORY_MODE_UNSPECIFIED: _ClassVar[MemoryMode]
    MEMORY_MODE_ON: _ClassVar[MemoryMode]
    MEMORY_MODE_OFF: _ClassVar[MemoryMode]
    MEMORY_MODE_SHADOW: _ClassVar[MemoryMode]

class Outcome(int, metaclass=_enum_type_wrapper.EnumTypeWrapper):
    __slots__ = ()
    OUTCOME_UNSPECIFIED: _ClassVar[Outcome]
    OUTCOME_READY_FOR_VERIFICATION: _ClassVar[Outcome]
    OUTCOME_ESCALATED: _ClassVar[Outcome]
    OUTCOME_PAUSED: _ClassVar[Outcome]
    OUTCOME_REFUSED: _ClassVar[Outcome]
    OUTCOME_FAILED: _ClassVar[Outcome]
    OUTCOME_CANCELLED: _ClassVar[Outcome]
MEMORY_MODE_UNSPECIFIED: MemoryMode
MEMORY_MODE_ON: MemoryMode
MEMORY_MODE_OFF: MemoryMode
MEMORY_MODE_SHADOW: MemoryMode
OUTCOME_UNSPECIFIED: Outcome
OUTCOME_READY_FOR_VERIFICATION: Outcome
OUTCOME_ESCALATED: Outcome
OUTCOME_PAUSED: Outcome
OUTCOME_REFUSED: Outcome
OUTCOME_FAILED: Outcome
OUTCOME_CANCELLED: Outcome

class BrowserQaStep(_message.Message):
    __slots__ = ("action", "selector", "value")
    ACTION_FIELD_NUMBER: _ClassVar[int]
    SELECTOR_FIELD_NUMBER: _ClassVar[int]
    VALUE_FIELD_NUMBER: _ClassVar[int]
    action: str
    selector: str
    value: str
    def __init__(self, action: _Optional[str] = ..., selector: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...

class BrowserQaVisualSpec(_message.Message):
    __slots__ = ("baseline_key", "check_id", "threshold", "pixel_tolerance", "update_baseline")
    BASELINE_KEY_FIELD_NUMBER: _ClassVar[int]
    CHECK_ID_FIELD_NUMBER: _ClassVar[int]
    THRESHOLD_FIELD_NUMBER: _ClassVar[int]
    PIXEL_TOLERANCE_FIELD_NUMBER: _ClassVar[int]
    UPDATE_BASELINE_FIELD_NUMBER: _ClassVar[int]
    baseline_key: str
    check_id: str
    threshold: float
    pixel_tolerance: int
    update_baseline: bool
    def __init__(self, baseline_key: _Optional[str] = ..., check_id: _Optional[str] = ..., threshold: _Optional[float] = ..., pixel_tolerance: _Optional[int] = ..., update_baseline: _Optional[bool] = ...) -> None: ...

class BrowserQaRequest(_message.Message):
    __slots__ = ("url", "steps", "viewports", "a11y", "tenant_id", "task_id", "timeout_ms", "trace", "visual")
    URL_FIELD_NUMBER: _ClassVar[int]
    STEPS_FIELD_NUMBER: _ClassVar[int]
    VIEWPORTS_FIELD_NUMBER: _ClassVar[int]
    A11Y_FIELD_NUMBER: _ClassVar[int]
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    TIMEOUT_MS_FIELD_NUMBER: _ClassVar[int]
    TRACE_FIELD_NUMBER: _ClassVar[int]
    VISUAL_FIELD_NUMBER: _ClassVar[int]
    url: str
    steps: _containers.RepeatedCompositeFieldContainer[BrowserQaStep]
    viewports: _containers.RepeatedScalarFieldContainer[int]
    a11y: bool
    tenant_id: str
    task_id: str
    timeout_ms: int
    trace: bool
    visual: BrowserQaVisualSpec
    def __init__(self, url: _Optional[str] = ..., steps: _Optional[_Iterable[_Union[BrowserQaStep, _Mapping]]] = ..., viewports: _Optional[_Iterable[int]] = ..., a11y: _Optional[bool] = ..., tenant_id: _Optional[str] = ..., task_id: _Optional[str] = ..., timeout_ms: _Optional[int] = ..., trace: _Optional[bool] = ..., visual: _Optional[_Union[BrowserQaVisualSpec, _Mapping]] = ...) -> None: ...

class BrowserQaVisualResult(_message.Message):
    __slots__ = ("check_id", "baseline_key", "viewport", "status", "passed", "diff_ratio", "diff_pixels", "total_pixels", "threshold", "pixel_tolerance", "size_mismatch", "current_sha256", "baseline_sha256", "diff_ref", "message")
    CHECK_ID_FIELD_NUMBER: _ClassVar[int]
    BASELINE_KEY_FIELD_NUMBER: _ClassVar[int]
    VIEWPORT_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    PASSED_FIELD_NUMBER: _ClassVar[int]
    DIFF_RATIO_FIELD_NUMBER: _ClassVar[int]
    DIFF_PIXELS_FIELD_NUMBER: _ClassVar[int]
    TOTAL_PIXELS_FIELD_NUMBER: _ClassVar[int]
    THRESHOLD_FIELD_NUMBER: _ClassVar[int]
    PIXEL_TOLERANCE_FIELD_NUMBER: _ClassVar[int]
    SIZE_MISMATCH_FIELD_NUMBER: _ClassVar[int]
    CURRENT_SHA256_FIELD_NUMBER: _ClassVar[int]
    BASELINE_SHA256_FIELD_NUMBER: _ClassVar[int]
    DIFF_REF_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_FIELD_NUMBER: _ClassVar[int]
    check_id: str
    baseline_key: str
    viewport: int
    status: str
    passed: bool
    diff_ratio: float
    diff_pixels: int
    total_pixels: int
    threshold: float
    pixel_tolerance: int
    size_mismatch: bool
    current_sha256: str
    baseline_sha256: str
    diff_ref: str
    message: str
    def __init__(self, check_id: _Optional[str] = ..., baseline_key: _Optional[str] = ..., viewport: _Optional[int] = ..., status: _Optional[str] = ..., passed: _Optional[bool] = ..., diff_ratio: _Optional[float] = ..., diff_pixels: _Optional[int] = ..., total_pixels: _Optional[int] = ..., threshold: _Optional[float] = ..., pixel_tolerance: _Optional[int] = ..., size_mismatch: _Optional[bool] = ..., current_sha256: _Optional[str] = ..., baseline_sha256: _Optional[str] = ..., diff_ref: _Optional[str] = ..., message: _Optional[str] = ...) -> None: ...

class BrowserQaResult(_message.Message):
    __slots__ = ("viewport", "passed", "failures", "a11y_violations", "screenshot_ref", "console_errors", "trace_ref", "visual_diff", "visual_ref")
    VIEWPORT_FIELD_NUMBER: _ClassVar[int]
    PASSED_FIELD_NUMBER: _ClassVar[int]
    FAILURES_FIELD_NUMBER: _ClassVar[int]
    A11Y_VIOLATIONS_FIELD_NUMBER: _ClassVar[int]
    SCREENSHOT_REF_FIELD_NUMBER: _ClassVar[int]
    CONSOLE_ERRORS_FIELD_NUMBER: _ClassVar[int]
    TRACE_REF_FIELD_NUMBER: _ClassVar[int]
    VISUAL_DIFF_FIELD_NUMBER: _ClassVar[int]
    VISUAL_REF_FIELD_NUMBER: _ClassVar[int]
    viewport: int
    passed: bool
    failures: _containers.RepeatedScalarFieldContainer[str]
    a11y_violations: int
    screenshot_ref: str
    console_errors: _containers.RepeatedScalarFieldContainer[str]
    trace_ref: str
    visual_diff: BrowserQaVisualResult
    visual_ref: str
    def __init__(self, viewport: _Optional[int] = ..., passed: _Optional[bool] = ..., failures: _Optional[_Iterable[str]] = ..., a11y_violations: _Optional[int] = ..., screenshot_ref: _Optional[str] = ..., console_errors: _Optional[_Iterable[str]] = ..., trace_ref: _Optional[str] = ..., visual_diff: _Optional[_Union[BrowserQaVisualResult, _Mapping]] = ..., visual_ref: _Optional[str] = ...) -> None: ...

class BrowserQaResponse(_message.Message):
    __slots__ = ("results",)
    RESULTS_FIELD_NUMBER: _ClassVar[int]
    results: _containers.RepeatedCompositeFieldContainer[BrowserQaResult]
    def __init__(self, results: _Optional[_Iterable[_Union[BrowserQaResult, _Mapping]]] = ...) -> None: ...

class ResultHead(_message.Message):
    __slots__ = ("task_id", "platform_task_id", "role", "head_commit")
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    PLATFORM_TASK_ID_FIELD_NUMBER: _ClassVar[int]
    ROLE_FIELD_NUMBER: _ClassVar[int]
    HEAD_COMMIT_FIELD_NUMBER: _ClassVar[int]
    task_id: str
    platform_task_id: str
    role: str
    head_commit: str
    def __init__(self, task_id: _Optional[str] = ..., platform_task_id: _Optional[str] = ..., role: _Optional[str] = ..., head_commit: _Optional[str] = ...) -> None: ...

class PublishResultRequest(_message.Message):
    __slots__ = ("scope", "work_item_id", "title", "repo_ref", "base_commit", "heads")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    REPO_REF_FIELD_NUMBER: _ClassVar[int]
    BASE_COMMIT_FIELD_NUMBER: _ClassVar[int]
    HEADS_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    work_item_id: str
    title: str
    repo_ref: str
    base_commit: str
    heads: _containers.RepeatedCompositeFieldContainer[ResultHead]
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., work_item_id: _Optional[str] = ..., title: _Optional[str] = ..., repo_ref: _Optional[str] = ..., base_commit: _Optional[str] = ..., heads: _Optional[_Iterable[_Union[ResultHead, _Mapping]]] = ...) -> None: ...

class PublishResultResponse(_message.Message):
    __slots__ = ("published", "branch", "head_commit", "base_commit", "evidence_id", "change_set_id", "files", "additions", "deletions", "reason", "pushed_branch", "push_remote", "push_error", "default_branch", "push_skipped_reason")
    PUBLISHED_FIELD_NUMBER: _ClassVar[int]
    BRANCH_FIELD_NUMBER: _ClassVar[int]
    HEAD_COMMIT_FIELD_NUMBER: _ClassVar[int]
    BASE_COMMIT_FIELD_NUMBER: _ClassVar[int]
    EVIDENCE_ID_FIELD_NUMBER: _ClassVar[int]
    CHANGE_SET_ID_FIELD_NUMBER: _ClassVar[int]
    FILES_FIELD_NUMBER: _ClassVar[int]
    ADDITIONS_FIELD_NUMBER: _ClassVar[int]
    DELETIONS_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    PUSHED_BRANCH_FIELD_NUMBER: _ClassVar[int]
    PUSH_REMOTE_FIELD_NUMBER: _ClassVar[int]
    PUSH_ERROR_FIELD_NUMBER: _ClassVar[int]
    DEFAULT_BRANCH_FIELD_NUMBER: _ClassVar[int]
    PUSH_SKIPPED_REASON_FIELD_NUMBER: _ClassVar[int]
    published: bool
    branch: str
    head_commit: str
    base_commit: str
    evidence_id: str
    change_set_id: str
    files: _containers.RepeatedScalarFieldContainer[str]
    additions: int
    deletions: int
    reason: str
    pushed_branch: str
    push_remote: str
    push_error: str
    default_branch: str
    push_skipped_reason: str
    def __init__(self, published: _Optional[bool] = ..., branch: _Optional[str] = ..., head_commit: _Optional[str] = ..., base_commit: _Optional[str] = ..., evidence_id: _Optional[str] = ..., change_set_id: _Optional[str] = ..., files: _Optional[_Iterable[str]] = ..., additions: _Optional[int] = ..., deletions: _Optional[int] = ..., reason: _Optional[str] = ..., pushed_branch: _Optional[str] = ..., push_remote: _Optional[str] = ..., push_error: _Optional[str] = ..., default_branch: _Optional[str] = ..., push_skipped_reason: _Optional[str] = ...) -> None: ...

class StartTaskRequest(_message.Message):
    __slots__ = ("idempotency_key", "fencing_token", "contract", "adapter_hint", "sandbox_profile", "candidate_overlay", "model_pin", "memory_mode")
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    FENCING_TOKEN_FIELD_NUMBER: _ClassVar[int]
    CONTRACT_FIELD_NUMBER: _ClassVar[int]
    ADAPTER_HINT_FIELD_NUMBER: _ClassVar[int]
    SANDBOX_PROFILE_FIELD_NUMBER: _ClassVar[int]
    CANDIDATE_OVERLAY_FIELD_NUMBER: _ClassVar[int]
    MODEL_PIN_FIELD_NUMBER: _ClassVar[int]
    MEMORY_MODE_FIELD_NUMBER: _ClassVar[int]
    idempotency_key: str
    fencing_token: int
    contract: _common_pb2.TaskContract
    adapter_hint: str
    sandbox_profile: str
    candidate_overlay: CandidateOverlay
    model_pin: ModelPin
    memory_mode: MemoryMode
    def __init__(self, idempotency_key: _Optional[str] = ..., fencing_token: _Optional[int] = ..., contract: _Optional[_Union[_common_pb2.TaskContract, _Mapping]] = ..., adapter_hint: _Optional[str] = ..., sandbox_profile: _Optional[str] = ..., candidate_overlay: _Optional[_Union[CandidateOverlay, _Mapping]] = ..., model_pin: _Optional[_Union[ModelPin, _Mapping]] = ..., memory_mode: _Optional[_Union[MemoryMode, str]] = ...) -> None: ...

class ModelPin(_message.Message):
    __slots__ = ("adapter", "tier", "model")
    ADAPTER_FIELD_NUMBER: _ClassVar[int]
    TIER_FIELD_NUMBER: _ClassVar[int]
    MODEL_FIELD_NUMBER: _ClassVar[int]
    adapter: str
    tier: str
    model: str
    def __init__(self, adapter: _Optional[str] = ..., tier: _Optional[str] = ..., model: _Optional[str] = ...) -> None: ...

class CandidateOverlay(_message.Message):
    __slots__ = ("candidate_id", "kind", "payload", "target")
    CANDIDATE_ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    PAYLOAD_FIELD_NUMBER: _ClassVar[int]
    TARGET_FIELD_NUMBER: _ClassVar[int]
    candidate_id: str
    kind: str
    payload: _struct_pb2.Struct
    target: str
    def __init__(self, candidate_id: _Optional[str] = ..., kind: _Optional[str] = ..., payload: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., target: _Optional[str] = ...) -> None: ...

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
    __slots__ = ("session_id", "outcome", "reason", "evidence_ids", "checkpoint_id", "inbox_item_id", "error", "usage", "attestation_digest", "head_commit", "diff_ref", "output_json", "tool_calls", "checks", "changed_files", "candidate_overlay")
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
    OUTPUT_JSON_FIELD_NUMBER: _ClassVar[int]
    TOOL_CALLS_FIELD_NUMBER: _ClassVar[int]
    CHECKS_FIELD_NUMBER: _ClassVar[int]
    CHANGED_FILES_FIELD_NUMBER: _ClassVar[int]
    CANDIDATE_OVERLAY_FIELD_NUMBER: _ClassVar[int]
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
    output_json: str
    tool_calls: _containers.RepeatedCompositeFieldContainer[ToolCallStep]
    checks: _containers.RepeatedCompositeFieldContainer[CheckResult]
    changed_files: _containers.RepeatedCompositeFieldContainer[FileChange]
    candidate_overlay: CandidateOverlay
    def __init__(self, session_id: _Optional[str] = ..., outcome: _Optional[_Union[Outcome, str]] = ..., reason: _Optional[str] = ..., evidence_ids: _Optional[_Iterable[str]] = ..., checkpoint_id: _Optional[str] = ..., inbox_item_id: _Optional[str] = ..., error: _Optional[_Union[_common_pb2.Error, _Mapping]] = ..., usage: _Optional[_Union[_common_pb2.Budget, _Mapping]] = ..., attestation_digest: _Optional[str] = ..., head_commit: _Optional[str] = ..., diff_ref: _Optional[str] = ..., output_json: _Optional[str] = ..., tool_calls: _Optional[_Iterable[_Union[ToolCallStep, _Mapping]]] = ..., checks: _Optional[_Iterable[_Union[CheckResult, _Mapping]]] = ..., changed_files: _Optional[_Iterable[_Union[FileChange, _Mapping]]] = ..., candidate_overlay: _Optional[_Union[CandidateOverlay, _Mapping]] = ...) -> None: ...

class CheckResult(_message.Message):
    __slots__ = ("check_id", "command", "call_id", "status", "exit_code", "timed_out", "duration_ms")
    CHECK_ID_FIELD_NUMBER: _ClassVar[int]
    COMMAND_FIELD_NUMBER: _ClassVar[int]
    CALL_ID_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    EXIT_CODE_FIELD_NUMBER: _ClassVar[int]
    TIMED_OUT_FIELD_NUMBER: _ClassVar[int]
    DURATION_MS_FIELD_NUMBER: _ClassVar[int]
    check_id: str
    command: str
    call_id: str
    status: str
    exit_code: int
    timed_out: bool
    duration_ms: int
    def __init__(self, check_id: _Optional[str] = ..., command: _Optional[str] = ..., call_id: _Optional[str] = ..., status: _Optional[str] = ..., exit_code: _Optional[int] = ..., timed_out: _Optional[bool] = ..., duration_ms: _Optional[int] = ...) -> None: ...

class FileChange(_message.Message):
    __slots__ = ("status", "path", "additions", "deletions")
    STATUS_FIELD_NUMBER: _ClassVar[int]
    PATH_FIELD_NUMBER: _ClassVar[int]
    ADDITIONS_FIELD_NUMBER: _ClassVar[int]
    DELETIONS_FIELD_NUMBER: _ClassVar[int]
    status: str
    path: str
    additions: int
    deletions: int
    def __init__(self, status: _Optional[str] = ..., path: _Optional[str] = ..., additions: _Optional[int] = ..., deletions: _Optional[int] = ...) -> None: ...

class ListSessionsRequest(_message.Message):
    __slots__ = ("tenant_id", "states", "task_id", "work_item_id", "agent_role", "adapter", "page_size", "page_token")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    STATES_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    AGENT_ROLE_FIELD_NUMBER: _ClassVar[int]
    ADAPTER_FIELD_NUMBER: _ClassVar[int]
    PAGE_SIZE_FIELD_NUMBER: _ClassVar[int]
    PAGE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    states: _containers.RepeatedScalarFieldContainer[str]
    task_id: str
    work_item_id: str
    agent_role: str
    adapter: str
    page_size: int
    page_token: str
    def __init__(self, tenant_id: _Optional[str] = ..., states: _Optional[_Iterable[str]] = ..., task_id: _Optional[str] = ..., work_item_id: _Optional[str] = ..., agent_role: _Optional[str] = ..., adapter: _Optional[str] = ..., page_size: _Optional[int] = ..., page_token: _Optional[str] = ...) -> None: ...

class ListSessionsResponse(_message.Message):
    __slots__ = ("sessions", "next_page_token")
    SESSIONS_FIELD_NUMBER: _ClassVar[int]
    NEXT_PAGE_TOKEN_FIELD_NUMBER: _ClassVar[int]
    sessions: _containers.RepeatedCompositeFieldContainer[SessionSummary]
    next_page_token: str
    def __init__(self, sessions: _Optional[_Iterable[_Union[SessionSummary, _Mapping]]] = ..., next_page_token: _Optional[str] = ...) -> None: ...

class SessionSummary(_message.Message):
    __slots__ = ("session_id", "task_id", "work_item_id", "project_id", "state", "adapter", "sandbox_profile", "agent_role", "risk_tier", "fencing_token", "turn", "repair_loops", "last_checkpoint_id", "outcome", "outcome_reason", "runner_id", "live", "loop_phase", "spent", "limit", "created_at", "updated_at", "agent_run_id", "goal")
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    PROJECT_ID_FIELD_NUMBER: _ClassVar[int]
    STATE_FIELD_NUMBER: _ClassVar[int]
    ADAPTER_FIELD_NUMBER: _ClassVar[int]
    SANDBOX_PROFILE_FIELD_NUMBER: _ClassVar[int]
    AGENT_ROLE_FIELD_NUMBER: _ClassVar[int]
    RISK_TIER_FIELD_NUMBER: _ClassVar[int]
    FENCING_TOKEN_FIELD_NUMBER: _ClassVar[int]
    TURN_FIELD_NUMBER: _ClassVar[int]
    REPAIR_LOOPS_FIELD_NUMBER: _ClassVar[int]
    LAST_CHECKPOINT_ID_FIELD_NUMBER: _ClassVar[int]
    OUTCOME_FIELD_NUMBER: _ClassVar[int]
    OUTCOME_REASON_FIELD_NUMBER: _ClassVar[int]
    RUNNER_ID_FIELD_NUMBER: _ClassVar[int]
    LIVE_FIELD_NUMBER: _ClassVar[int]
    LOOP_PHASE_FIELD_NUMBER: _ClassVar[int]
    SPENT_FIELD_NUMBER: _ClassVar[int]
    LIMIT_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_FIELD_NUMBER: _ClassVar[int]
    UPDATED_AT_FIELD_NUMBER: _ClassVar[int]
    AGENT_RUN_ID_FIELD_NUMBER: _ClassVar[int]
    GOAL_FIELD_NUMBER: _ClassVar[int]
    session_id: str
    task_id: str
    work_item_id: str
    project_id: str
    state: str
    adapter: str
    sandbox_profile: str
    agent_role: str
    risk_tier: str
    fencing_token: int
    turn: int
    repair_loops: int
    last_checkpoint_id: str
    outcome: str
    outcome_reason: str
    runner_id: str
    live: bool
    loop_phase: str
    spent: _common_pb2.Budget
    limit: _common_pb2.Budget
    created_at: str
    updated_at: str
    agent_run_id: str
    goal: str
    def __init__(self, session_id: _Optional[str] = ..., task_id: _Optional[str] = ..., work_item_id: _Optional[str] = ..., project_id: _Optional[str] = ..., state: _Optional[str] = ..., adapter: _Optional[str] = ..., sandbox_profile: _Optional[str] = ..., agent_role: _Optional[str] = ..., risk_tier: _Optional[str] = ..., fencing_token: _Optional[int] = ..., turn: _Optional[int] = ..., repair_loops: _Optional[int] = ..., last_checkpoint_id: _Optional[str] = ..., outcome: _Optional[str] = ..., outcome_reason: _Optional[str] = ..., runner_id: _Optional[str] = ..., live: _Optional[bool] = ..., loop_phase: _Optional[str] = ..., spent: _Optional[_Union[_common_pb2.Budget, _Mapping]] = ..., limit: _Optional[_Union[_common_pb2.Budget, _Mapping]] = ..., created_at: _Optional[str] = ..., updated_at: _Optional[str] = ..., agent_run_id: _Optional[str] = ..., goal: _Optional[str] = ...) -> None: ...

class ContractSummary(_message.Message):
    __slots__ = ("task_id", "work_item_id", "project_id", "agent_role", "goal", "risk_tier", "autonomy", "contract_hash", "spec_id", "spec_version", "acceptance_ids", "required_checks", "ownership_paths", "protected_paths", "allowed_capabilities", "forbidden_actions", "memory_profile", "context_profile", "repo_ref", "base_commit", "escalation_sla_minutes", "budget", "non_goals")
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    WORK_ITEM_ID_FIELD_NUMBER: _ClassVar[int]
    PROJECT_ID_FIELD_NUMBER: _ClassVar[int]
    AGENT_ROLE_FIELD_NUMBER: _ClassVar[int]
    GOAL_FIELD_NUMBER: _ClassVar[int]
    RISK_TIER_FIELD_NUMBER: _ClassVar[int]
    AUTONOMY_FIELD_NUMBER: _ClassVar[int]
    CONTRACT_HASH_FIELD_NUMBER: _ClassVar[int]
    SPEC_ID_FIELD_NUMBER: _ClassVar[int]
    SPEC_VERSION_FIELD_NUMBER: _ClassVar[int]
    ACCEPTANCE_IDS_FIELD_NUMBER: _ClassVar[int]
    REQUIRED_CHECKS_FIELD_NUMBER: _ClassVar[int]
    OWNERSHIP_PATHS_FIELD_NUMBER: _ClassVar[int]
    PROTECTED_PATHS_FIELD_NUMBER: _ClassVar[int]
    ALLOWED_CAPABILITIES_FIELD_NUMBER: _ClassVar[int]
    FORBIDDEN_ACTIONS_FIELD_NUMBER: _ClassVar[int]
    MEMORY_PROFILE_FIELD_NUMBER: _ClassVar[int]
    CONTEXT_PROFILE_FIELD_NUMBER: _ClassVar[int]
    REPO_REF_FIELD_NUMBER: _ClassVar[int]
    BASE_COMMIT_FIELD_NUMBER: _ClassVar[int]
    ESCALATION_SLA_MINUTES_FIELD_NUMBER: _ClassVar[int]
    BUDGET_FIELD_NUMBER: _ClassVar[int]
    NON_GOALS_FIELD_NUMBER: _ClassVar[int]
    task_id: str
    work_item_id: str
    project_id: str
    agent_role: str
    goal: str
    risk_tier: str
    autonomy: str
    contract_hash: str
    spec_id: str
    spec_version: int
    acceptance_ids: _containers.RepeatedScalarFieldContainer[str]
    required_checks: _containers.RepeatedScalarFieldContainer[str]
    ownership_paths: _containers.RepeatedScalarFieldContainer[str]
    protected_paths: _containers.RepeatedScalarFieldContainer[str]
    allowed_capabilities: _containers.RepeatedScalarFieldContainer[str]
    forbidden_actions: _containers.RepeatedScalarFieldContainer[str]
    memory_profile: str
    context_profile: str
    repo_ref: str
    base_commit: str
    escalation_sla_minutes: int
    budget: _common_pb2.Budget
    non_goals: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, task_id: _Optional[str] = ..., work_item_id: _Optional[str] = ..., project_id: _Optional[str] = ..., agent_role: _Optional[str] = ..., goal: _Optional[str] = ..., risk_tier: _Optional[str] = ..., autonomy: _Optional[str] = ..., contract_hash: _Optional[str] = ..., spec_id: _Optional[str] = ..., spec_version: _Optional[int] = ..., acceptance_ids: _Optional[_Iterable[str]] = ..., required_checks: _Optional[_Iterable[str]] = ..., ownership_paths: _Optional[_Iterable[str]] = ..., protected_paths: _Optional[_Iterable[str]] = ..., allowed_capabilities: _Optional[_Iterable[str]] = ..., forbidden_actions: _Optional[_Iterable[str]] = ..., memory_profile: _Optional[str] = ..., context_profile: _Optional[str] = ..., repo_ref: _Optional[str] = ..., base_commit: _Optional[str] = ..., escalation_sla_minutes: _Optional[int] = ..., budget: _Optional[_Union[_common_pb2.Budget, _Mapping]] = ..., non_goals: _Optional[_Iterable[str]] = ...) -> None: ...

class ToolCallStep(_message.Message):
    __slots__ = ("call_id", "capability", "tool_id", "side_effect_class", "status", "error_code", "message", "duration_ms", "latency_ms", "policy_decision_id", "verdict", "policy_reason", "deciding_policies", "guard_verdict", "hook_reasons", "args", "result", "native", "side_effect", "idempotency_key", "backend", "requested_at", "completed_at")
    CALL_ID_FIELD_NUMBER: _ClassVar[int]
    CAPABILITY_FIELD_NUMBER: _ClassVar[int]
    TOOL_ID_FIELD_NUMBER: _ClassVar[int]
    SIDE_EFFECT_CLASS_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    ERROR_CODE_FIELD_NUMBER: _ClassVar[int]
    MESSAGE_FIELD_NUMBER: _ClassVar[int]
    DURATION_MS_FIELD_NUMBER: _ClassVar[int]
    LATENCY_MS_FIELD_NUMBER: _ClassVar[int]
    POLICY_DECISION_ID_FIELD_NUMBER: _ClassVar[int]
    VERDICT_FIELD_NUMBER: _ClassVar[int]
    POLICY_REASON_FIELD_NUMBER: _ClassVar[int]
    DECIDING_POLICIES_FIELD_NUMBER: _ClassVar[int]
    GUARD_VERDICT_FIELD_NUMBER: _ClassVar[int]
    HOOK_REASONS_FIELD_NUMBER: _ClassVar[int]
    ARGS_FIELD_NUMBER: _ClassVar[int]
    RESULT_FIELD_NUMBER: _ClassVar[int]
    NATIVE_FIELD_NUMBER: _ClassVar[int]
    SIDE_EFFECT_FIELD_NUMBER: _ClassVar[int]
    IDEMPOTENCY_KEY_FIELD_NUMBER: _ClassVar[int]
    BACKEND_FIELD_NUMBER: _ClassVar[int]
    REQUESTED_AT_FIELD_NUMBER: _ClassVar[int]
    COMPLETED_AT_FIELD_NUMBER: _ClassVar[int]
    call_id: str
    capability: str
    tool_id: str
    side_effect_class: str
    status: str
    error_code: str
    message: str
    duration_ms: int
    latency_ms: int
    policy_decision_id: str
    verdict: str
    policy_reason: str
    deciding_policies: _containers.RepeatedScalarFieldContainer[str]
    guard_verdict: str
    hook_reasons: _containers.RepeatedScalarFieldContainer[str]
    args: _struct_pb2.Struct
    result: _struct_pb2.Struct
    native: bool
    side_effect: bool
    idempotency_key: str
    backend: str
    requested_at: str
    completed_at: str
    def __init__(self, call_id: _Optional[str] = ..., capability: _Optional[str] = ..., tool_id: _Optional[str] = ..., side_effect_class: _Optional[str] = ..., status: _Optional[str] = ..., error_code: _Optional[str] = ..., message: _Optional[str] = ..., duration_ms: _Optional[int] = ..., latency_ms: _Optional[int] = ..., policy_decision_id: _Optional[str] = ..., verdict: _Optional[str] = ..., policy_reason: _Optional[str] = ..., deciding_policies: _Optional[_Iterable[str]] = ..., guard_verdict: _Optional[str] = ..., hook_reasons: _Optional[_Iterable[str]] = ..., args: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., result: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ..., native: _Optional[bool] = ..., side_effect: _Optional[bool] = ..., idempotency_key: _Optional[str] = ..., backend: _Optional[str] = ..., requested_at: _Optional[str] = ..., completed_at: _Optional[str] = ...) -> None: ...

class StepEvent(_message.Message):
    __slots__ = ("seq", "kind", "phase", "at", "summary", "data")
    SEQ_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    PHASE_FIELD_NUMBER: _ClassVar[int]
    AT_FIELD_NUMBER: _ClassVar[int]
    SUMMARY_FIELD_NUMBER: _ClassVar[int]
    DATA_FIELD_NUMBER: _ClassVar[int]
    seq: int
    kind: str
    phase: str
    at: str
    summary: str
    data: _struct_pb2.Struct
    def __init__(self, seq: _Optional[int] = ..., kind: _Optional[str] = ..., phase: _Optional[str] = ..., at: _Optional[str] = ..., summary: _Optional[str] = ..., data: _Optional[_Union[_struct_pb2.Struct, _Mapping]] = ...) -> None: ...

class LoopStep(_message.Message):
    __slots__ = ("turn", "started_at", "ended_at", "duration_ms", "tool_calls", "events", "tokens_in", "tokens_out", "usd", "workspace_fingerprint", "text")
    TURN_FIELD_NUMBER: _ClassVar[int]
    STARTED_AT_FIELD_NUMBER: _ClassVar[int]
    ENDED_AT_FIELD_NUMBER: _ClassVar[int]
    DURATION_MS_FIELD_NUMBER: _ClassVar[int]
    TOOL_CALLS_FIELD_NUMBER: _ClassVar[int]
    EVENTS_FIELD_NUMBER: _ClassVar[int]
    TOKENS_IN_FIELD_NUMBER: _ClassVar[int]
    TOKENS_OUT_FIELD_NUMBER: _ClassVar[int]
    USD_FIELD_NUMBER: _ClassVar[int]
    WORKSPACE_FINGERPRINT_FIELD_NUMBER: _ClassVar[int]
    TEXT_FIELD_NUMBER: _ClassVar[int]
    turn: int
    started_at: str
    ended_at: str
    duration_ms: int
    tool_calls: _containers.RepeatedCompositeFieldContainer[ToolCallStep]
    events: _containers.RepeatedCompositeFieldContainer[StepEvent]
    tokens_in: int
    tokens_out: int
    usd: float
    workspace_fingerprint: str
    text: str
    def __init__(self, turn: _Optional[int] = ..., started_at: _Optional[str] = ..., ended_at: _Optional[str] = ..., duration_ms: _Optional[int] = ..., tool_calls: _Optional[_Iterable[_Union[ToolCallStep, _Mapping]]] = ..., events: _Optional[_Iterable[_Union[StepEvent, _Mapping]]] = ..., tokens_in: _Optional[int] = ..., tokens_out: _Optional[int] = ..., usd: _Optional[float] = ..., workspace_fingerprint: _Optional[str] = ..., text: _Optional[str] = ...) -> None: ...

class CheckpointInfo(_message.Message):
    __slots__ = ("checkpoint_id", "kind", "sequence", "journal_seq", "workspace_fingerprint", "fencing_token", "agent_run_id", "created_at", "latest", "resumable", "not_resumable_reason")
    CHECKPOINT_ID_FIELD_NUMBER: _ClassVar[int]
    KIND_FIELD_NUMBER: _ClassVar[int]
    SEQUENCE_FIELD_NUMBER: _ClassVar[int]
    JOURNAL_SEQ_FIELD_NUMBER: _ClassVar[int]
    WORKSPACE_FINGERPRINT_FIELD_NUMBER: _ClassVar[int]
    FENCING_TOKEN_FIELD_NUMBER: _ClassVar[int]
    AGENT_RUN_ID_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_FIELD_NUMBER: _ClassVar[int]
    LATEST_FIELD_NUMBER: _ClassVar[int]
    RESUMABLE_FIELD_NUMBER: _ClassVar[int]
    NOT_RESUMABLE_REASON_FIELD_NUMBER: _ClassVar[int]
    checkpoint_id: str
    kind: str
    sequence: int
    journal_seq: int
    workspace_fingerprint: str
    fencing_token: int
    agent_run_id: str
    created_at: str
    latest: bool
    resumable: bool
    not_resumable_reason: str
    def __init__(self, checkpoint_id: _Optional[str] = ..., kind: _Optional[str] = ..., sequence: _Optional[int] = ..., journal_seq: _Optional[int] = ..., workspace_fingerprint: _Optional[str] = ..., fencing_token: _Optional[int] = ..., agent_run_id: _Optional[str] = ..., created_at: _Optional[str] = ..., latest: _Optional[bool] = ..., resumable: _Optional[bool] = ..., not_resumable_reason: _Optional[str] = ...) -> None: ...

class ListCheckpointsResponse(_message.Message):
    __slots__ = ("checkpoints",)
    CHECKPOINTS_FIELD_NUMBER: _ClassVar[int]
    checkpoints: _containers.RepeatedCompositeFieldContainer[CheckpointInfo]
    def __init__(self, checkpoints: _Optional[_Iterable[_Union[CheckpointInfo, _Mapping]]] = ...) -> None: ...

class BudgetDimension(_message.Message):
    __slots__ = ("name", "used", "limit", "pct", "status")
    NAME_FIELD_NUMBER: _ClassVar[int]
    USED_FIELD_NUMBER: _ClassVar[int]
    LIMIT_FIELD_NUMBER: _ClassVar[int]
    PCT_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    name: str
    used: float
    limit: float
    pct: float
    status: str
    def __init__(self, name: _Optional[str] = ..., used: _Optional[float] = ..., limit: _Optional[float] = ..., pct: _Optional[float] = ..., status: _Optional[str] = ...) -> None: ...

class BudgetMeter(_message.Message):
    __slots__ = ("dimensions",)
    DIMENSIONS_FIELD_NUMBER: _ClassVar[int]
    dimensions: _containers.RepeatedCompositeFieldContainer[BudgetDimension]
    def __init__(self, dimensions: _Optional[_Iterable[_Union[BudgetDimension, _Mapping]]] = ...) -> None: ...

class AttestationInfo(_message.Message):
    __slots__ = ("attestation_id", "digest", "signed", "signature_key_id", "issued_at", "expires_at", "policy_bundle_hash", "kernel", "verified", "problems", "profile_hash")
    ATTESTATION_ID_FIELD_NUMBER: _ClassVar[int]
    DIGEST_FIELD_NUMBER: _ClassVar[int]
    SIGNED_FIELD_NUMBER: _ClassVar[int]
    SIGNATURE_KEY_ID_FIELD_NUMBER: _ClassVar[int]
    ISSUED_AT_FIELD_NUMBER: _ClassVar[int]
    EXPIRES_AT_FIELD_NUMBER: _ClassVar[int]
    POLICY_BUNDLE_HASH_FIELD_NUMBER: _ClassVar[int]
    KERNEL_FIELD_NUMBER: _ClassVar[int]
    VERIFIED_FIELD_NUMBER: _ClassVar[int]
    PROBLEMS_FIELD_NUMBER: _ClassVar[int]
    PROFILE_HASH_FIELD_NUMBER: _ClassVar[int]
    attestation_id: str
    digest: str
    signed: bool
    signature_key_id: str
    issued_at: str
    expires_at: str
    policy_bundle_hash: str
    kernel: str
    verified: bool
    problems: _containers.RepeatedScalarFieldContainer[str]
    profile_hash: str
    def __init__(self, attestation_id: _Optional[str] = ..., digest: _Optional[str] = ..., signed: _Optional[bool] = ..., signature_key_id: _Optional[str] = ..., issued_at: _Optional[str] = ..., expires_at: _Optional[str] = ..., policy_bundle_hash: _Optional[str] = ..., kernel: _Optional[str] = ..., verified: _Optional[bool] = ..., problems: _Optional[_Iterable[str]] = ..., profile_hash: _Optional[str] = ...) -> None: ...

class SandboxInfo(_message.Message):
    __slots__ = ("sandbox_id", "driver", "image_ref", "image_digest", "profile_id", "isolation", "min_isolation", "network_mode", "egress_allow", "credential_proxy", "attestation", "live", "status", "cpus", "memory_mb", "ttl_sec", "read_only_workspace", "side_effects", "source")
    SANDBOX_ID_FIELD_NUMBER: _ClassVar[int]
    DRIVER_FIELD_NUMBER: _ClassVar[int]
    IMAGE_REF_FIELD_NUMBER: _ClassVar[int]
    IMAGE_DIGEST_FIELD_NUMBER: _ClassVar[int]
    PROFILE_ID_FIELD_NUMBER: _ClassVar[int]
    ISOLATION_FIELD_NUMBER: _ClassVar[int]
    MIN_ISOLATION_FIELD_NUMBER: _ClassVar[int]
    NETWORK_MODE_FIELD_NUMBER: _ClassVar[int]
    EGRESS_ALLOW_FIELD_NUMBER: _ClassVar[int]
    CREDENTIAL_PROXY_FIELD_NUMBER: _ClassVar[int]
    ATTESTATION_FIELD_NUMBER: _ClassVar[int]
    LIVE_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    CPUS_FIELD_NUMBER: _ClassVar[int]
    MEMORY_MB_FIELD_NUMBER: _ClassVar[int]
    TTL_SEC_FIELD_NUMBER: _ClassVar[int]
    READ_ONLY_WORKSPACE_FIELD_NUMBER: _ClassVar[int]
    SIDE_EFFECTS_FIELD_NUMBER: _ClassVar[int]
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    sandbox_id: str
    driver: str
    image_ref: str
    image_digest: str
    profile_id: str
    isolation: str
    min_isolation: str
    network_mode: str
    egress_allow: _containers.RepeatedScalarFieldContainer[str]
    credential_proxy: str
    attestation: AttestationInfo
    live: bool
    status: str
    cpus: float
    memory_mb: int
    ttl_sec: int
    read_only_workspace: bool
    side_effects: _containers.RepeatedScalarFieldContainer[str]
    source: str
    def __init__(self, sandbox_id: _Optional[str] = ..., driver: _Optional[str] = ..., image_ref: _Optional[str] = ..., image_digest: _Optional[str] = ..., profile_id: _Optional[str] = ..., isolation: _Optional[str] = ..., min_isolation: _Optional[str] = ..., network_mode: _Optional[str] = ..., egress_allow: _Optional[_Iterable[str]] = ..., credential_proxy: _Optional[str] = ..., attestation: _Optional[_Union[AttestationInfo, _Mapping]] = ..., live: _Optional[bool] = ..., status: _Optional[str] = ..., cpus: _Optional[float] = ..., memory_mb: _Optional[int] = ..., ttl_sec: _Optional[int] = ..., read_only_workspace: _Optional[bool] = ..., side_effects: _Optional[_Iterable[str]] = ..., source: _Optional[str] = ...) -> None: ...

class FailureAttribution(_message.Message):
    __slots__ = ("attribution_id", "failure_class", "confidence", "root_cause", "root_cause_key", "recovery_kind", "recovery_planned", "escalated", "at", "seq", "error")
    ATTRIBUTION_ID_FIELD_NUMBER: _ClassVar[int]
    FAILURE_CLASS_FIELD_NUMBER: _ClassVar[int]
    CONFIDENCE_FIELD_NUMBER: _ClassVar[int]
    ROOT_CAUSE_FIELD_NUMBER: _ClassVar[int]
    ROOT_CAUSE_KEY_FIELD_NUMBER: _ClassVar[int]
    RECOVERY_KIND_FIELD_NUMBER: _ClassVar[int]
    RECOVERY_PLANNED_FIELD_NUMBER: _ClassVar[int]
    ESCALATED_FIELD_NUMBER: _ClassVar[int]
    AT_FIELD_NUMBER: _ClassVar[int]
    SEQ_FIELD_NUMBER: _ClassVar[int]
    ERROR_FIELD_NUMBER: _ClassVar[int]
    attribution_id: str
    failure_class: str
    confidence: float
    root_cause: str
    root_cause_key: str
    recovery_kind: str
    recovery_planned: str
    escalated: bool
    at: str
    seq: int
    error: str
    def __init__(self, attribution_id: _Optional[str] = ..., failure_class: _Optional[str] = ..., confidence: _Optional[float] = ..., root_cause: _Optional[str] = ..., root_cause_key: _Optional[str] = ..., recovery_kind: _Optional[str] = ..., recovery_planned: _Optional[str] = ..., escalated: _Optional[bool] = ..., at: _Optional[str] = ..., seq: _Optional[int] = ..., error: _Optional[str] = ...) -> None: ...

class EntropyAudit(_message.Message):
    __slots__ = ("evidence_id", "score", "blocking", "warnings", "within_thresholds", "at", "seq")
    EVIDENCE_ID_FIELD_NUMBER: _ClassVar[int]
    SCORE_FIELD_NUMBER: _ClassVar[int]
    BLOCKING_FIELD_NUMBER: _ClassVar[int]
    WARNINGS_FIELD_NUMBER: _ClassVar[int]
    WITHIN_THRESHOLDS_FIELD_NUMBER: _ClassVar[int]
    AT_FIELD_NUMBER: _ClassVar[int]
    SEQ_FIELD_NUMBER: _ClassVar[int]
    evidence_id: str
    score: float
    blocking: int
    warnings: int
    within_thresholds: bool
    at: str
    seq: int
    def __init__(self, evidence_id: _Optional[str] = ..., score: _Optional[float] = ..., blocking: _Optional[int] = ..., warnings: _Optional[int] = ..., within_thresholds: _Optional[bool] = ..., at: _Optional[str] = ..., seq: _Optional[int] = ...) -> None: ...

class JournalIntegrity(_message.Message):
    __slots__ = ("entries", "chain_valid", "broken_at_seq", "head_hash")
    ENTRIES_FIELD_NUMBER: _ClassVar[int]
    CHAIN_VALID_FIELD_NUMBER: _ClassVar[int]
    BROKEN_AT_SEQ_FIELD_NUMBER: _ClassVar[int]
    HEAD_HASH_FIELD_NUMBER: _ClassVar[int]
    entries: int
    chain_valid: bool
    broken_at_seq: int
    head_hash: str
    def __init__(self, entries: _Optional[int] = ..., chain_valid: _Optional[bool] = ..., broken_at_seq: _Optional[int] = ..., head_hash: _Optional[str] = ...) -> None: ...

class InterventionEntry(_message.Message):
    __slots__ = ("type", "actor", "reason_code", "at", "seq")
    TYPE_FIELD_NUMBER: _ClassVar[int]
    ACTOR_FIELD_NUMBER: _ClassVar[int]
    REASON_CODE_FIELD_NUMBER: _ClassVar[int]
    AT_FIELD_NUMBER: _ClassVar[int]
    SEQ_FIELD_NUMBER: _ClassVar[int]
    type: str
    actor: str
    reason_code: str
    at: str
    seq: int
    def __init__(self, type: _Optional[str] = ..., actor: _Optional[str] = ..., reason_code: _Optional[str] = ..., at: _Optional[str] = ..., seq: _Optional[int] = ...) -> None: ...

class ResumeFromCheckpointRequest(_message.Message):
    __slots__ = ("session", "checkpoint_id", "actor", "reason", "fencing_token")
    SESSION_FIELD_NUMBER: _ClassVar[int]
    CHECKPOINT_ID_FIELD_NUMBER: _ClassVar[int]
    ACTOR_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    FENCING_TOKEN_FIELD_NUMBER: _ClassVar[int]
    session: SessionRef
    checkpoint_id: str
    actor: str
    reason: str
    fencing_token: int
    def __init__(self, session: _Optional[_Union[SessionRef, _Mapping]] = ..., checkpoint_id: _Optional[str] = ..., actor: _Optional[str] = ..., reason: _Optional[str] = ..., fencing_token: _Optional[int] = ...) -> None: ...

class ResumeRequestRecord(_message.Message):
    __slots__ = ("request_id", "session_id", "task_id", "checkpoint_id", "requested_by", "reason", "status", "honoured_fencing_token", "created_at", "resolved_at", "note")
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    SESSION_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    CHECKPOINT_ID_FIELD_NUMBER: _ClassVar[int]
    REQUESTED_BY_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    HONOURED_FENCING_TOKEN_FIELD_NUMBER: _ClassVar[int]
    CREATED_AT_FIELD_NUMBER: _ClassVar[int]
    RESOLVED_AT_FIELD_NUMBER: _ClassVar[int]
    NOTE_FIELD_NUMBER: _ClassVar[int]
    request_id: str
    session_id: str
    task_id: str
    checkpoint_id: str
    requested_by: str
    reason: str
    status: str
    honoured_fencing_token: int
    created_at: str
    resolved_at: str
    note: str
    def __init__(self, request_id: _Optional[str] = ..., session_id: _Optional[str] = ..., task_id: _Optional[str] = ..., checkpoint_id: _Optional[str] = ..., requested_by: _Optional[str] = ..., reason: _Optional[str] = ..., status: _Optional[str] = ..., honoured_fencing_token: _Optional[int] = ..., created_at: _Optional[str] = ..., resolved_at: _Optional[str] = ..., note: _Optional[str] = ...) -> None: ...

class SessionDetail(_message.Message):
    __slots__ = ("summary", "contract", "loop_phase", "steps", "checkpoints", "budget", "sandbox", "attributions", "entropy", "resume_requests", "journal", "decision_trace", "outcome", "interventions", "lifecycle")
    SUMMARY_FIELD_NUMBER: _ClassVar[int]
    CONTRACT_FIELD_NUMBER: _ClassVar[int]
    LOOP_PHASE_FIELD_NUMBER: _ClassVar[int]
    STEPS_FIELD_NUMBER: _ClassVar[int]
    CHECKPOINTS_FIELD_NUMBER: _ClassVar[int]
    BUDGET_FIELD_NUMBER: _ClassVar[int]
    SANDBOX_FIELD_NUMBER: _ClassVar[int]
    ATTRIBUTIONS_FIELD_NUMBER: _ClassVar[int]
    ENTROPY_FIELD_NUMBER: _ClassVar[int]
    RESUME_REQUESTS_FIELD_NUMBER: _ClassVar[int]
    JOURNAL_FIELD_NUMBER: _ClassVar[int]
    DECISION_TRACE_FIELD_NUMBER: _ClassVar[int]
    OUTCOME_FIELD_NUMBER: _ClassVar[int]
    INTERVENTIONS_FIELD_NUMBER: _ClassVar[int]
    LIFECYCLE_FIELD_NUMBER: _ClassVar[int]
    summary: SessionSummary
    contract: ContractSummary
    loop_phase: str
    steps: _containers.RepeatedCompositeFieldContainer[LoopStep]
    checkpoints: _containers.RepeatedCompositeFieldContainer[CheckpointInfo]
    budget: BudgetMeter
    sandbox: SandboxInfo
    attributions: _containers.RepeatedCompositeFieldContainer[FailureAttribution]
    entropy: _containers.RepeatedCompositeFieldContainer[EntropyAudit]
    resume_requests: _containers.RepeatedCompositeFieldContainer[ResumeRequestRecord]
    journal: JournalIntegrity
    decision_trace: _containers.RepeatedScalarFieldContainer[str]
    outcome: TaskOutcome
    interventions: _containers.RepeatedCompositeFieldContainer[InterventionEntry]
    lifecycle: _containers.RepeatedCompositeFieldContainer[StepEvent]
    def __init__(self, summary: _Optional[_Union[SessionSummary, _Mapping]] = ..., contract: _Optional[_Union[ContractSummary, _Mapping]] = ..., loop_phase: _Optional[str] = ..., steps: _Optional[_Iterable[_Union[LoopStep, _Mapping]]] = ..., checkpoints: _Optional[_Iterable[_Union[CheckpointInfo, _Mapping]]] = ..., budget: _Optional[_Union[BudgetMeter, _Mapping]] = ..., sandbox: _Optional[_Union[SandboxInfo, _Mapping]] = ..., attributions: _Optional[_Iterable[_Union[FailureAttribution, _Mapping]]] = ..., entropy: _Optional[_Iterable[_Union[EntropyAudit, _Mapping]]] = ..., resume_requests: _Optional[_Iterable[_Union[ResumeRequestRecord, _Mapping]]] = ..., journal: _Optional[_Union[JournalIntegrity, _Mapping]] = ..., decision_trace: _Optional[_Iterable[str]] = ..., outcome: _Optional[_Union[TaskOutcome, _Mapping]] = ..., interventions: _Optional[_Iterable[_Union[InterventionEntry, _Mapping]]] = ..., lifecycle: _Optional[_Iterable[_Union[StepEvent, _Mapping]]] = ...) -> None: ...

class RunnerHealthRequest(_message.Message):
    __slots__ = ("tenant_id",)
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    def __init__(self, tenant_id: _Optional[str] = ...) -> None: ...

class DriverInfo(_message.Message):
    __slots__ = ("name", "isolation", "kernel", "allowed_isolation", "healthy", "detail")
    NAME_FIELD_NUMBER: _ClassVar[int]
    ISOLATION_FIELD_NUMBER: _ClassVar[int]
    KERNEL_FIELD_NUMBER: _ClassVar[int]
    ALLOWED_ISOLATION_FIELD_NUMBER: _ClassVar[int]
    HEALTHY_FIELD_NUMBER: _ClassVar[int]
    DETAIL_FIELD_NUMBER: _ClassVar[int]
    name: str
    isolation: str
    kernel: str
    allowed_isolation: _containers.RepeatedScalarFieldContainer[str]
    healthy: bool
    detail: str
    def __init__(self, name: _Optional[str] = ..., isolation: _Optional[str] = ..., kernel: _Optional[str] = ..., allowed_isolation: _Optional[_Iterable[str]] = ..., healthy: _Optional[bool] = ..., detail: _Optional[str] = ...) -> None: ...

class SandboxProfileInfo(_message.Message):
    __slots__ = ("profile_id", "image_pinned", "image_digest", "min_isolation", "network_mode", "attestable", "detail")
    PROFILE_ID_FIELD_NUMBER: _ClassVar[int]
    IMAGE_PINNED_FIELD_NUMBER: _ClassVar[int]
    IMAGE_DIGEST_FIELD_NUMBER: _ClassVar[int]
    MIN_ISOLATION_FIELD_NUMBER: _ClassVar[int]
    NETWORK_MODE_FIELD_NUMBER: _ClassVar[int]
    ATTESTABLE_FIELD_NUMBER: _ClassVar[int]
    DETAIL_FIELD_NUMBER: _ClassVar[int]
    profile_id: str
    image_pinned: bool
    image_digest: str
    min_isolation: str
    network_mode: str
    attestable: bool
    detail: str
    def __init__(self, profile_id: _Optional[str] = ..., image_pinned: _Optional[bool] = ..., image_digest: _Optional[str] = ..., min_isolation: _Optional[str] = ..., network_mode: _Optional[str] = ..., attestable: _Optional[bool] = ..., detail: _Optional[str] = ...) -> None: ...

class HookInfo(_message.Message):
    __slots__ = ("id", "version", "events", "fail_mode", "profile", "protected", "owner", "disabled")
    ID_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    EVENTS_FIELD_NUMBER: _ClassVar[int]
    FAIL_MODE_FIELD_NUMBER: _ClassVar[int]
    PROFILE_FIELD_NUMBER: _ClassVar[int]
    PROTECTED_FIELD_NUMBER: _ClassVar[int]
    OWNER_FIELD_NUMBER: _ClassVar[int]
    DISABLED_FIELD_NUMBER: _ClassVar[int]
    id: str
    version: str
    events: _containers.RepeatedScalarFieldContainer[str]
    fail_mode: str
    profile: str
    protected: bool
    owner: str
    disabled: bool
    def __init__(self, id: _Optional[str] = ..., version: _Optional[str] = ..., events: _Optional[_Iterable[str]] = ..., fail_mode: _Optional[str] = ..., profile: _Optional[str] = ..., protected: _Optional[bool] = ..., owner: _Optional[str] = ..., disabled: _Optional[bool] = ...) -> None: ...

class RunnerHealth(_message.Message):
    __slots__ = ("runner_id", "harness_version", "draining", "max_sessions", "active_sessions", "backlog", "tenant_sessions_by_state", "drivers", "profiles", "hooks_manifest_digest", "hooks", "hook_profile", "default_adapter", "adapters", "policy_bundle_hash", "started_at", "uptime_sec", "free_slots", "store")
    class TenantSessionsByStateEntry(_message.Message):
        __slots__ = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: str
        value: int
        def __init__(self, key: _Optional[str] = ..., value: _Optional[int] = ...) -> None: ...
    RUNNER_ID_FIELD_NUMBER: _ClassVar[int]
    HARNESS_VERSION_FIELD_NUMBER: _ClassVar[int]
    DRAINING_FIELD_NUMBER: _ClassVar[int]
    MAX_SESSIONS_FIELD_NUMBER: _ClassVar[int]
    ACTIVE_SESSIONS_FIELD_NUMBER: _ClassVar[int]
    BACKLOG_FIELD_NUMBER: _ClassVar[int]
    TENANT_SESSIONS_BY_STATE_FIELD_NUMBER: _ClassVar[int]
    DRIVERS_FIELD_NUMBER: _ClassVar[int]
    PROFILES_FIELD_NUMBER: _ClassVar[int]
    HOOKS_MANIFEST_DIGEST_FIELD_NUMBER: _ClassVar[int]
    HOOKS_FIELD_NUMBER: _ClassVar[int]
    HOOK_PROFILE_FIELD_NUMBER: _ClassVar[int]
    DEFAULT_ADAPTER_FIELD_NUMBER: _ClassVar[int]
    ADAPTERS_FIELD_NUMBER: _ClassVar[int]
    POLICY_BUNDLE_HASH_FIELD_NUMBER: _ClassVar[int]
    STARTED_AT_FIELD_NUMBER: _ClassVar[int]
    UPTIME_SEC_FIELD_NUMBER: _ClassVar[int]
    FREE_SLOTS_FIELD_NUMBER: _ClassVar[int]
    STORE_FIELD_NUMBER: _ClassVar[int]
    runner_id: str
    harness_version: str
    draining: bool
    max_sessions: int
    active_sessions: int
    backlog: int
    tenant_sessions_by_state: _containers.ScalarMap[str, int]
    drivers: _containers.RepeatedCompositeFieldContainer[DriverInfo]
    profiles: _containers.RepeatedCompositeFieldContainer[SandboxProfileInfo]
    hooks_manifest_digest: str
    hooks: _containers.RepeatedCompositeFieldContainer[HookInfo]
    hook_profile: str
    default_adapter: str
    adapters: _containers.RepeatedScalarFieldContainer[str]
    policy_bundle_hash: str
    started_at: str
    uptime_sec: int
    free_slots: int
    store: str
    def __init__(self, runner_id: _Optional[str] = ..., harness_version: _Optional[str] = ..., draining: _Optional[bool] = ..., max_sessions: _Optional[int] = ..., active_sessions: _Optional[int] = ..., backlog: _Optional[int] = ..., tenant_sessions_by_state: _Optional[_Mapping[str, int]] = ..., drivers: _Optional[_Iterable[_Union[DriverInfo, _Mapping]]] = ..., profiles: _Optional[_Iterable[_Union[SandboxProfileInfo, _Mapping]]] = ..., hooks_manifest_digest: _Optional[str] = ..., hooks: _Optional[_Iterable[_Union[HookInfo, _Mapping]]] = ..., hook_profile: _Optional[str] = ..., default_adapter: _Optional[str] = ..., adapters: _Optional[_Iterable[str]] = ..., policy_bundle_hash: _Optional[str] = ..., started_at: _Optional[str] = ..., uptime_sec: _Optional[int] = ..., free_slots: _Optional[int] = ..., store: _Optional[str] = ...) -> None: ...
