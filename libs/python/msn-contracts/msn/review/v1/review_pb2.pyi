from msn.common.v1 import common_pb2 as _common_pb2
from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class ReviewRequest(_message.Message):
    __slots__ = ("scope", "change_set_id", "revision", "unified_diff", "task_id", "risk_tier", "skip_llm", "acceptance_criteria", "title", "preview_url")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    CHANGE_SET_ID_FIELD_NUMBER: _ClassVar[int]
    REVISION_FIELD_NUMBER: _ClassVar[int]
    UNIFIED_DIFF_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    RISK_TIER_FIELD_NUMBER: _ClassVar[int]
    SKIP_LLM_FIELD_NUMBER: _ClassVar[int]
    ACCEPTANCE_CRITERIA_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    PREVIEW_URL_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    change_set_id: str
    revision: int
    unified_diff: str
    task_id: str
    risk_tier: str
    skip_llm: bool
    acceptance_criteria: _containers.RepeatedScalarFieldContainer[str]
    title: str
    preview_url: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., change_set_id: _Optional[str] = ..., revision: _Optional[int] = ..., unified_diff: _Optional[str] = ..., task_id: _Optional[str] = ..., risk_tier: _Optional[str] = ..., skip_llm: _Optional[bool] = ..., acceptance_criteria: _Optional[_Iterable[str]] = ..., title: _Optional[str] = ..., preview_url: _Optional[str] = ...) -> None: ...

class ReviewFinding(_message.Message):
    __slots__ = ("source", "rule_id", "severity", "category", "file", "line", "title", "rationale", "suggested_patch")
    SOURCE_FIELD_NUMBER: _ClassVar[int]
    RULE_ID_FIELD_NUMBER: _ClassVar[int]
    SEVERITY_FIELD_NUMBER: _ClassVar[int]
    CATEGORY_FIELD_NUMBER: _ClassVar[int]
    FILE_FIELD_NUMBER: _ClassVar[int]
    LINE_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    RATIONALE_FIELD_NUMBER: _ClassVar[int]
    SUGGESTED_PATCH_FIELD_NUMBER: _ClassVar[int]
    source: str
    rule_id: str
    severity: str
    category: str
    file: str
    line: int
    title: str
    rationale: str
    suggested_patch: str
    def __init__(self, source: _Optional[str] = ..., rule_id: _Optional[str] = ..., severity: _Optional[str] = ..., category: _Optional[str] = ..., file: _Optional[str] = ..., line: _Optional[int] = ..., title: _Optional[str] = ..., rationale: _Optional[str] = ..., suggested_patch: _Optional[str] = ...) -> None: ...

class SecurityCheck(_message.Message):
    __slots__ = ("method", "result", "examined", "total", "summary", "findings", "rule_set_version", "limitations")
    METHOD_FIELD_NUMBER: _ClassVar[int]
    RESULT_FIELD_NUMBER: _ClassVar[int]
    EXAMINED_FIELD_NUMBER: _ClassVar[int]
    TOTAL_FIELD_NUMBER: _ClassVar[int]
    SUMMARY_FIELD_NUMBER: _ClassVar[int]
    FINDINGS_FIELD_NUMBER: _ClassVar[int]
    RULE_SET_VERSION_FIELD_NUMBER: _ClassVar[int]
    LIMITATIONS_FIELD_NUMBER: _ClassVar[int]
    method: str
    result: str
    examined: int
    total: int
    summary: str
    findings: _containers.RepeatedCompositeFieldContainer[ReviewFinding]
    rule_set_version: str
    limitations: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, method: _Optional[str] = ..., result: _Optional[str] = ..., examined: _Optional[int] = ..., total: _Optional[int] = ..., summary: _Optional[str] = ..., findings: _Optional[_Iterable[_Union[ReviewFinding, _Mapping]]] = ..., rule_set_version: _Optional[str] = ..., limitations: _Optional[_Iterable[str]] = ...) -> None: ...

class ReviewReport(_message.Message):
    __slots__ = ("findings", "checks", "llm_status", "llm_model", "llm_error", "analyzers", "guard_used")
    FINDINGS_FIELD_NUMBER: _ClassVar[int]
    CHECKS_FIELD_NUMBER: _ClassVar[int]
    LLM_STATUS_FIELD_NUMBER: _ClassVar[int]
    LLM_MODEL_FIELD_NUMBER: _ClassVar[int]
    LLM_ERROR_FIELD_NUMBER: _ClassVar[int]
    ANALYZERS_FIELD_NUMBER: _ClassVar[int]
    GUARD_USED_FIELD_NUMBER: _ClassVar[int]
    findings: _containers.RepeatedCompositeFieldContainer[ReviewFinding]
    checks: _containers.RepeatedCompositeFieldContainer[SecurityCheck]
    llm_status: str
    llm_model: str
    llm_error: str
    analyzers: _containers.RepeatedScalarFieldContainer[str]
    guard_used: bool
    def __init__(self, findings: _Optional[_Iterable[_Union[ReviewFinding, _Mapping]]] = ..., checks: _Optional[_Iterable[_Union[SecurityCheck, _Mapping]]] = ..., llm_status: _Optional[str] = ..., llm_model: _Optional[str] = ..., llm_error: _Optional[str] = ..., analyzers: _Optional[_Iterable[str]] = ..., guard_used: _Optional[bool] = ...) -> None: ...

class ReviewFeedbackRequest(_message.Message):
    __slots__ = ("scope", "finding_id", "change_set_id", "rule_id", "category", "severity", "file", "title", "reason", "decided_by")
    SCOPE_FIELD_NUMBER: _ClassVar[int]
    FINDING_ID_FIELD_NUMBER: _ClassVar[int]
    CHANGE_SET_ID_FIELD_NUMBER: _ClassVar[int]
    RULE_ID_FIELD_NUMBER: _ClassVar[int]
    CATEGORY_FIELD_NUMBER: _ClassVar[int]
    SEVERITY_FIELD_NUMBER: _ClassVar[int]
    FILE_FIELD_NUMBER: _ClassVar[int]
    TITLE_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    DECIDED_BY_FIELD_NUMBER: _ClassVar[int]
    scope: _common_pb2.TenantScope
    finding_id: str
    change_set_id: str
    rule_id: str
    category: str
    severity: str
    file: str
    title: str
    reason: str
    decided_by: str
    def __init__(self, scope: _Optional[_Union[_common_pb2.TenantScope, _Mapping]] = ..., finding_id: _Optional[str] = ..., change_set_id: _Optional[str] = ..., rule_id: _Optional[str] = ..., category: _Optional[str] = ..., severity: _Optional[str] = ..., file: _Optional[str] = ..., title: _Optional[str] = ..., reason: _Optional[str] = ..., decided_by: _Optional[str] = ...) -> None: ...

class ReviewFeedbackResponse(_message.Message):
    __slots__ = ("memory_id", "lifecycle_status")
    MEMORY_ID_FIELD_NUMBER: _ClassVar[int]
    LIFECYCLE_STATUS_FIELD_NUMBER: _ClassVar[int]
    memory_id: str
    lifecycle_status: str
    def __init__(self, memory_id: _Optional[str] = ..., lifecycle_status: _Optional[str] = ...) -> None: ...
