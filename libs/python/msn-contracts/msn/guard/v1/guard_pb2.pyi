from google.protobuf.internal import containers as _containers
from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from collections.abc import Iterable as _Iterable, Mapping as _Mapping
from typing import ClassVar as _ClassVar, Optional as _Optional, Union as _Union

DESCRIPTOR: _descriptor.FileDescriptor

class ShellRequest(_message.Message):
    __slots__ = ("command", "autonomy", "protected_paths")
    COMMAND_FIELD_NUMBER: _ClassVar[int]
    AUTONOMY_FIELD_NUMBER: _ClassVar[int]
    PROTECTED_PATHS_FIELD_NUMBER: _ClassVar[int]
    command: str
    autonomy: str
    protected_paths: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, command: _Optional[str] = ..., autonomy: _Optional[str] = ..., protected_paths: _Optional[_Iterable[str]] = ...) -> None: ...

class ShellSegment(_message.Message):
    __slots__ = ("argv", "operator", "category", "flags")
    ARGV_FIELD_NUMBER: _ClassVar[int]
    OPERATOR_FIELD_NUMBER: _ClassVar[int]
    CATEGORY_FIELD_NUMBER: _ClassVar[int]
    FLAGS_FIELD_NUMBER: _ClassVar[int]
    argv: _containers.RepeatedScalarFieldContainer[str]
    operator: str
    category: str
    flags: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, argv: _Optional[_Iterable[str]] = ..., operator: _Optional[str] = ..., category: _Optional[str] = ..., flags: _Optional[_Iterable[str]] = ...) -> None: ...

class ShellAnalysis(_message.Message):
    __slots__ = ("parse_ok", "compound", "segments", "verdict", "reasons", "touched_paths", "side_effect_class")
    PARSE_OK_FIELD_NUMBER: _ClassVar[int]
    COMPOUND_FIELD_NUMBER: _ClassVar[int]
    SEGMENTS_FIELD_NUMBER: _ClassVar[int]
    VERDICT_FIELD_NUMBER: _ClassVar[int]
    REASONS_FIELD_NUMBER: _ClassVar[int]
    TOUCHED_PATHS_FIELD_NUMBER: _ClassVar[int]
    SIDE_EFFECT_CLASS_FIELD_NUMBER: _ClassVar[int]
    parse_ok: bool
    compound: bool
    segments: _containers.RepeatedCompositeFieldContainer[ShellSegment]
    verdict: str
    reasons: _containers.RepeatedScalarFieldContainer[str]
    touched_paths: _containers.RepeatedScalarFieldContainer[str]
    side_effect_class: str
    def __init__(self, parse_ok: _Optional[bool] = ..., compound: _Optional[bool] = ..., segments: _Optional[_Iterable[_Union[ShellSegment, _Mapping]]] = ..., verdict: _Optional[str] = ..., reasons: _Optional[_Iterable[str]] = ..., touched_paths: _Optional[_Iterable[str]] = ..., side_effect_class: _Optional[str] = ...) -> None: ...

class EgressRequest(_message.Message):
    __slots__ = ("rules", "method", "url", "resolved_ips", "vars")
    class VarsEntry(_message.Message):
        __slots__ = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: str
        value: str
        def __init__(self, key: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...
    RULES_FIELD_NUMBER: _ClassVar[int]
    METHOD_FIELD_NUMBER: _ClassVar[int]
    URL_FIELD_NUMBER: _ClassVar[int]
    RESOLVED_IPS_FIELD_NUMBER: _ClassVar[int]
    VARS_FIELD_NUMBER: _ClassVar[int]
    rules: _containers.RepeatedScalarFieldContainer[str]
    method: str
    url: str
    resolved_ips: _containers.RepeatedScalarFieldContainer[str]
    vars: _containers.ScalarMap[str, str]
    def __init__(self, rules: _Optional[_Iterable[str]] = ..., method: _Optional[str] = ..., url: _Optional[str] = ..., resolved_ips: _Optional[_Iterable[str]] = ..., vars: _Optional[_Mapping[str, str]] = ...) -> None: ...

class EgressDecision(_message.Message):
    __slots__ = ("allowed", "reason", "matched_rule")
    ALLOWED_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    MATCHED_RULE_FIELD_NUMBER: _ClassVar[int]
    allowed: bool
    reason: str
    matched_rule: str
    def __init__(self, allowed: _Optional[bool] = ..., reason: _Optional[str] = ..., matched_rule: _Optional[str] = ...) -> None: ...

class CredentialBinding(_message.Message):
    __slots__ = ("placeholder", "host_pattern", "path_pattern", "methods", "secret_ref", "expires_at_unix", "tenant_id", "task_id")
    PLACEHOLDER_FIELD_NUMBER: _ClassVar[int]
    HOST_PATTERN_FIELD_NUMBER: _ClassVar[int]
    PATH_PATTERN_FIELD_NUMBER: _ClassVar[int]
    METHODS_FIELD_NUMBER: _ClassVar[int]
    SECRET_REF_FIELD_NUMBER: _ClassVar[int]
    EXPIRES_AT_UNIX_FIELD_NUMBER: _ClassVar[int]
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    TASK_ID_FIELD_NUMBER: _ClassVar[int]
    placeholder: str
    host_pattern: str
    path_pattern: str
    methods: _containers.RepeatedScalarFieldContainer[str]
    secret_ref: str
    expires_at_unix: int
    tenant_id: str
    task_id: str
    def __init__(self, placeholder: _Optional[str] = ..., host_pattern: _Optional[str] = ..., path_pattern: _Optional[str] = ..., methods: _Optional[_Iterable[str]] = ..., secret_ref: _Optional[str] = ..., expires_at_unix: _Optional[int] = ..., tenant_id: _Optional[str] = ..., task_id: _Optional[str] = ...) -> None: ...

class SubstituteRequest(_message.Message):
    __slots__ = ("bindings", "method", "url", "headers", "resolved_secrets", "now_unix")
    class HeadersEntry(_message.Message):
        __slots__ = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: str
        value: str
        def __init__(self, key: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...
    class ResolvedSecretsEntry(_message.Message):
        __slots__ = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: str
        value: str
        def __init__(self, key: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...
    BINDINGS_FIELD_NUMBER: _ClassVar[int]
    METHOD_FIELD_NUMBER: _ClassVar[int]
    URL_FIELD_NUMBER: _ClassVar[int]
    HEADERS_FIELD_NUMBER: _ClassVar[int]
    RESOLVED_SECRETS_FIELD_NUMBER: _ClassVar[int]
    NOW_UNIX_FIELD_NUMBER: _ClassVar[int]
    bindings: _containers.RepeatedCompositeFieldContainer[CredentialBinding]
    method: str
    url: str
    headers: _containers.ScalarMap[str, str]
    resolved_secrets: _containers.ScalarMap[str, str]
    now_unix: int
    def __init__(self, bindings: _Optional[_Iterable[_Union[CredentialBinding, _Mapping]]] = ..., method: _Optional[str] = ..., url: _Optional[str] = ..., headers: _Optional[_Mapping[str, str]] = ..., resolved_secrets: _Optional[_Mapping[str, str]] = ..., now_unix: _Optional[int] = ...) -> None: ...

class SubstituteResponse(_message.Message):
    __slots__ = ("ok", "headers", "denied_reason", "substituted")
    class HeadersEntry(_message.Message):
        __slots__ = ("key", "value")
        KEY_FIELD_NUMBER: _ClassVar[int]
        VALUE_FIELD_NUMBER: _ClassVar[int]
        key: str
        value: str
        def __init__(self, key: _Optional[str] = ..., value: _Optional[str] = ...) -> None: ...
    OK_FIELD_NUMBER: _ClassVar[int]
    HEADERS_FIELD_NUMBER: _ClassVar[int]
    DENIED_REASON_FIELD_NUMBER: _ClassVar[int]
    SUBSTITUTED_FIELD_NUMBER: _ClassVar[int]
    ok: bool
    headers: _containers.ScalarMap[str, str]
    denied_reason: str
    substituted: int
    def __init__(self, ok: _Optional[bool] = ..., headers: _Optional[_Mapping[str, str]] = ..., denied_reason: _Optional[str] = ..., substituted: _Optional[int] = ...) -> None: ...

class ScanRequest(_message.Message):
    __slots__ = ("text", "redact", "include_pii")
    TEXT_FIELD_NUMBER: _ClassVar[int]
    REDACT_FIELD_NUMBER: _ClassVar[int]
    INCLUDE_PII_FIELD_NUMBER: _ClassVar[int]
    text: str
    redact: bool
    include_pii: bool
    def __init__(self, text: _Optional[str] = ..., redact: _Optional[bool] = ..., include_pii: _Optional[bool] = ...) -> None: ...

class Finding(_message.Message):
    __slots__ = ("kind", "start", "end", "preview")
    KIND_FIELD_NUMBER: _ClassVar[int]
    START_FIELD_NUMBER: _ClassVar[int]
    END_FIELD_NUMBER: _ClassVar[int]
    PREVIEW_FIELD_NUMBER: _ClassVar[int]
    kind: str
    start: int
    end: int
    preview: str
    def __init__(self, kind: _Optional[str] = ..., start: _Optional[int] = ..., end: _Optional[int] = ..., preview: _Optional[str] = ...) -> None: ...

class ScanResponse(_message.Message):
    __slots__ = ("findings", "redacted")
    FINDINGS_FIELD_NUMBER: _ClassVar[int]
    REDACTED_FIELD_NUMBER: _ClassVar[int]
    findings: _containers.RepeatedCompositeFieldContainer[Finding]
    redacted: str
    def __init__(self, findings: _Optional[_Iterable[_Union[Finding, _Mapping]]] = ..., redacted: _Optional[str] = ...) -> None: ...

class DiffRequest(_message.Message):
    __slots__ = ("unified_diff",)
    UNIFIED_DIFF_FIELD_NUMBER: _ClassVar[int]
    unified_diff: str
    def __init__(self, unified_diff: _Optional[str] = ...) -> None: ...

class Hunk(_message.Message):
    __slots__ = ("old_start", "old_lines", "new_start", "new_lines", "added", "removed")
    OLD_START_FIELD_NUMBER: _ClassVar[int]
    OLD_LINES_FIELD_NUMBER: _ClassVar[int]
    NEW_START_FIELD_NUMBER: _ClassVar[int]
    NEW_LINES_FIELD_NUMBER: _ClassVar[int]
    ADDED_FIELD_NUMBER: _ClassVar[int]
    REMOVED_FIELD_NUMBER: _ClassVar[int]
    old_start: int
    old_lines: int
    new_start: int
    new_lines: int
    added: _containers.RepeatedScalarFieldContainer[str]
    removed: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, old_start: _Optional[int] = ..., old_lines: _Optional[int] = ..., new_start: _Optional[int] = ..., new_lines: _Optional[int] = ..., added: _Optional[_Iterable[str]] = ..., removed: _Optional[_Iterable[str]] = ...) -> None: ...

class FileDiff(_message.Message):
    __slots__ = ("old_path", "new_path", "status", "binary", "hunks")
    OLD_PATH_FIELD_NUMBER: _ClassVar[int]
    NEW_PATH_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    BINARY_FIELD_NUMBER: _ClassVar[int]
    HUNKS_FIELD_NUMBER: _ClassVar[int]
    old_path: str
    new_path: str
    status: str
    binary: bool
    hunks: _containers.RepeatedCompositeFieldContainer[Hunk]
    def __init__(self, old_path: _Optional[str] = ..., new_path: _Optional[str] = ..., status: _Optional[str] = ..., binary: _Optional[bool] = ..., hunks: _Optional[_Iterable[_Union[Hunk, _Mapping]]] = ...) -> None: ...

class ParsedDiff(_message.Message):
    __slots__ = ("files",)
    FILES_FIELD_NUMBER: _ClassVar[int]
    files: _containers.RepeatedCompositeFieldContainer[FileDiff]
    def __init__(self, files: _Optional[_Iterable[_Union[FileDiff, _Mapping]]] = ...) -> None: ...

class EntropyThresholds(_message.Message):
    __slots__ = ("max_duplication_pct", "max_new_dependencies", "max_complexity_delta", "block_suppressions", "block_docs_drift", "duplication_min_tokens")
    MAX_DUPLICATION_PCT_FIELD_NUMBER: _ClassVar[int]
    MAX_NEW_DEPENDENCIES_FIELD_NUMBER: _ClassVar[int]
    MAX_COMPLEXITY_DELTA_FIELD_NUMBER: _ClassVar[int]
    BLOCK_SUPPRESSIONS_FIELD_NUMBER: _ClassVar[int]
    BLOCK_DOCS_DRIFT_FIELD_NUMBER: _ClassVar[int]
    DUPLICATION_MIN_TOKENS_FIELD_NUMBER: _ClassVar[int]
    max_duplication_pct: float
    max_new_dependencies: int
    max_complexity_delta: int
    block_suppressions: bool
    block_docs_drift: bool
    duplication_min_tokens: int
    def __init__(self, max_duplication_pct: _Optional[float] = ..., max_new_dependencies: _Optional[int] = ..., max_complexity_delta: _Optional[int] = ..., block_suppressions: _Optional[bool] = ..., block_docs_drift: _Optional[bool] = ..., duplication_min_tokens: _Optional[int] = ...) -> None: ...

class ArchitectureRule(_message.Message):
    __slots__ = ("from_glob", "to_glob", "reason")
    FROM_GLOB_FIELD_NUMBER: _ClassVar[int]
    TO_GLOB_FIELD_NUMBER: _ClassVar[int]
    REASON_FIELD_NUMBER: _ClassVar[int]
    from_glob: str
    to_glob: str
    reason: str
    def __init__(self, from_glob: _Optional[str] = ..., to_glob: _Optional[str] = ..., reason: _Optional[str] = ...) -> None: ...

class EntropyRequest(_message.Message):
    __slots__ = ("unified_diff", "thresholds", "protected_paths", "ownership_paths", "architecture_rules", "public_api_globs", "docs_globs")
    UNIFIED_DIFF_FIELD_NUMBER: _ClassVar[int]
    THRESHOLDS_FIELD_NUMBER: _ClassVar[int]
    PROTECTED_PATHS_FIELD_NUMBER: _ClassVar[int]
    OWNERSHIP_PATHS_FIELD_NUMBER: _ClassVar[int]
    ARCHITECTURE_RULES_FIELD_NUMBER: _ClassVar[int]
    PUBLIC_API_GLOBS_FIELD_NUMBER: _ClassVar[int]
    DOCS_GLOBS_FIELD_NUMBER: _ClassVar[int]
    unified_diff: str
    thresholds: EntropyThresholds
    protected_paths: _containers.RepeatedScalarFieldContainer[str]
    ownership_paths: _containers.RepeatedScalarFieldContainer[str]
    architecture_rules: _containers.RepeatedCompositeFieldContainer[ArchitectureRule]
    public_api_globs: _containers.RepeatedScalarFieldContainer[str]
    docs_globs: _containers.RepeatedScalarFieldContainer[str]
    def __init__(self, unified_diff: _Optional[str] = ..., thresholds: _Optional[_Union[EntropyThresholds, _Mapping]] = ..., protected_paths: _Optional[_Iterable[str]] = ..., ownership_paths: _Optional[_Iterable[str]] = ..., architecture_rules: _Optional[_Iterable[_Union[ArchitectureRule, _Mapping]]] = ..., public_api_globs: _Optional[_Iterable[str]] = ..., docs_globs: _Optional[_Iterable[str]] = ...) -> None: ...

class EntropyFinding(_message.Message):
    __slots__ = ("dimension", "severity", "value", "threshold", "location", "suggestion", "rule")
    DIMENSION_FIELD_NUMBER: _ClassVar[int]
    SEVERITY_FIELD_NUMBER: _ClassVar[int]
    VALUE_FIELD_NUMBER: _ClassVar[int]
    THRESHOLD_FIELD_NUMBER: _ClassVar[int]
    LOCATION_FIELD_NUMBER: _ClassVar[int]
    SUGGESTION_FIELD_NUMBER: _ClassVar[int]
    RULE_FIELD_NUMBER: _ClassVar[int]
    dimension: str
    severity: str
    value: str
    threshold: str
    location: str
    suggestion: str
    rule: str
    def __init__(self, dimension: _Optional[str] = ..., severity: _Optional[str] = ..., value: _Optional[str] = ..., threshold: _Optional[str] = ..., location: _Optional[str] = ..., suggestion: _Optional[str] = ..., rule: _Optional[str] = ...) -> None: ...

class EntropyReport(_message.Message):
    __slots__ = ("score", "blocking", "warnings", "within_thresholds")
    SCORE_FIELD_NUMBER: _ClassVar[int]
    BLOCKING_FIELD_NUMBER: _ClassVar[int]
    WARNINGS_FIELD_NUMBER: _ClassVar[int]
    WITHIN_THRESHOLDS_FIELD_NUMBER: _ClassVar[int]
    score: float
    blocking: _containers.RepeatedCompositeFieldContainer[EntropyFinding]
    warnings: _containers.RepeatedCompositeFieldContainer[EntropyFinding]
    within_thresholds: bool
    def __init__(self, score: _Optional[float] = ..., blocking: _Optional[_Iterable[_Union[EntropyFinding, _Mapping]]] = ..., warnings: _Optional[_Iterable[_Union[EntropyFinding, _Mapping]]] = ..., within_thresholds: _Optional[bool] = ...) -> None: ...
