"""Failure Attribution vocabulary, inputs, outputs and injected ports (docs/06 §6)."""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field

from ..core.vocabulary import DecidedBy, RiskTier


class FailureClass(StrEnum):
    SPEC = "SPEC"
    CODE_COMPILE = "CODE_COMPILE"
    CODE_LOGIC = "CODE_LOGIC"
    TEST_DEFECT = "TEST_DEFECT"
    ENV = "ENV"
    DATA = "DATA"
    DEPENDENCY_API = "DEPENDENCY_API"
    TOOL = "TOOL"
    POLICY = "POLICY"
    MODEL = "MODEL"
    BUDGET = "BUDGET"
    UNKNOWN = "UNKNOWN"


class RecoveryKind(StrEnum):
    REPAIR_CODE = "repair_code"
    INJECT_CONTEXT = "inject_context"
    RESET_ENV = "reset_env"
    QUARANTINE_TEST = "quarantine_test"
    RESET_DATA = "reset_data"
    FALLBACK_BACKEND = "fallback_backend"
    SWITCH_MODEL = "switch_model"
    REBUILD_CONTEXT = "rebuild_context"
    ASK_HUMAN = "ask_human"
    ESCALATE = "escalate"
    STOP = "stop"


#: Classes for which modifying production code is forbidden (docs/06 §6.1 "không sửa code").
NO_CODE_REPAIR_CLASSES: frozenset[FailureClass] = frozenset({
    FailureClass.ENV, FailureClass.TEST_DEFECT, FailureClass.POLICY, FailureClass.SPEC})

#: Max repair loops per risk tier (docs/06 §6.2 step 5: T0–T1 3, T2 4, T3+ 2 then human).
TIER_REPAIR_LOOPS: dict[RiskTier, int] = {RiskTier.T0: 3, RiskTier.T1: 3, RiskTier.T2: 4, RiskTier.T3: 2,
                                          RiskTier.T4: 2}

#: Contracts ErrorCode names (proto `ERROR_CODE_<NAME>` without prefix).
RETRYABLE_CODES: frozenset[str] = frozenset({"TIMEOUT", "UPSTREAM_TRANSIENT", "UPSTREAM_BROKEN"})
NO_FALLBACK_CODES: frozenset[str] = frozenset({"PERMISSION_DENIED", "POLICY_DENY", "NEED_LOGIN", "CONSENT_REQUIRED",
                                               "APPROVAL_REQUIRED", "BAD_INPUT"})

FailureSource = Literal["compile", "test", "tool", "gate", "executor", "command", "policy", "budget", "entropy"]
PolicyVerdict = Literal["allow", "ask", "deny", "transform"]


@dataclass(frozen=True)
class FailingTest:
    test_id: str
    name: str | None = None
    file: str | None = None
    message: str | None = None


@dataclass(frozen=True)
class PolicyDecision:
    verdict: PolicyVerdict
    decision_id: str | None = None
    reason: str | None = None


@dataclass(frozen=True)
class GateFailure:
    gate: str
    reasons: Sequence[str] = ()
    unmapped_ac_ids: Sequence[str] = ()
    contradictory_ac_ids: Sequence[str] = ()


@dataclass(frozen=True)
class Command:
    cmd: str
    args: Sequence[str] = ()
    cwd: str | None = None


@dataclass(frozen=True)
class FailureInput:
    """Everything the harness knows about one failure. Raw text is UNTRUSTED DATA: only matched, never obeyed."""

    tenant_id: str
    task_id: str
    attempt: int
    source: FailureSource = "command"
    exit_code: int | None = None
    error_code: str | None = None
    message: str | None = None
    stdout: str | None = None
    stderr: str | None = None
    stop_reason: str | None = None
    token_count: int | None = None
    max_context_tokens: int | None = None
    stall_detected: bool = False
    policy_decision: PolicyDecision | None = None
    gate_failure: GateFailure | None = None
    failing_tests: Sequence[FailingTest] = ()
    command: Command | None = None
    commit: str | None = None
    workspace_fingerprint: str | None = None
    evidence_ids: Sequence[str] = ()
    repo_id: str | None = None


@dataclass(frozen=True)
class Candidate:
    cls: FailureClass
    confidence: float
    signal: str
    root_cause: str
    discriminator: str | None = None


@dataclass(frozen=True)
class SourceLocation:
    file: str
    message: str
    line: int | None = None
    column: int | None = None
    code: str | None = None


ModelIssue = Literal["refusal", "context_overflow", "malformed_output", "loop"]


@dataclass
class RuleFacts:
    locations: list[SourceLocation] = field(default_factory=list)
    missing_module: tuple[str, bool] | None = None  # (specifier, relative)
    missing_export: tuple[str, str] | None = None  # (module, symbol)
    registry_missing: tuple[str, str | None] | None = None  # (pkg, version)
    is_assertion_failure: bool = False
    is_test_timeout: bool = False
    model_issue: ModelIssue | None = None
    policy_askable: bool = False
    constraint: str | None = None


class RecoveryPlan(BaseModel):
    model_config = ConfigDict(frozen=True)

    kind: RecoveryKind
    instructions: str
    refs: list[str] = Field(default_factory=list)


Outcome = Literal["recovered", "escalated", "failed"]


class AttributionRecord(BaseModel):
    """Persisted in exec.failure_attributions (RLS)."""

    model_config = ConfigDict(frozen=True)

    attribution_id: str
    tenant_id: str
    task_id: str
    attempt: int
    cls: FailureClass
    confidence: float
    decided_by: DecidedBy
    root_cause: str
    root_cause_key: str
    signature: str
    signals: list[str] = Field(default_factory=list)
    evidence_ids: list[str] = Field(default_factory=list)
    similar_memory_ids: list[str] = Field(default_factory=list)
    recovery_plan: RecoveryPlan
    workspace_fingerprint: str | None = None
    outcome: Outcome | None = None
    created_at: str


# ---------------------------------------------------------------- injected ports
@dataclass(frozen=True)
class RerunResult:
    runs: Sequence[bool]  # passed? per repetition
    evidence_ids: Sequence[str] = ()


class DifferentialRerunner(Protocol):
    """Re-runs the failing command/tests on a freshly provisioned, clean sandbox (same commit)."""

    def rerun_on_clean_env(self, tenant_id: str, task_id: str, commit: str | None, command: Command | None,
                           test_ids: Sequence[str], repetitions: int) -> RerunResult: ...


@dataclass(frozen=True)
class PackageInfo:
    declared: bool
    version: str | None = None


@dataclass(frozen=True)
class SymbolInfo:
    exists: bool
    version: str | None = None


class SymbolIndex(Protocol):
    """Code index / lockfile lookups (KnowledgeService). `None` = unknown."""

    def package_declared(self, tenant_id: str, repo_id: str | None, name: str) -> PackageInfo | None: ...
    def symbol_exists(self, tenant_id: str, repo_id: str | None, module: str, symbol: str) -> SymbolInfo | None: ...


@dataclass(frozen=True)
class TestRun:
    __test__ = False  # not a pytest test class

    test_id: str
    commit: str
    passed: bool
    at: str


class RunHistoryProvider(Protocol):
    def history(self, tenant_id: str, test_ids: Sequence[str]) -> Sequence[TestRun]: ...


@dataclass(frozen=True)
class FailureMemoryHit:
    memory_id: str
    similarity: float
    cls: FailureClass | None = None
    root_cause: str | None = None
    validated_fix: RecoveryPlan | None = None


class FailureMemory(Protocol):
    """Failure-memory lookup (Memory Engine, docs/07). Implementations MUST be tenant-scoped."""

    def lookup(self, tenant_id: str, signature: str, signature_hash: str, limit: int) -> Sequence[FailureMemoryHit]: ...


ClosedAnswer = Literal["yes", "no", "unknown"]
ClosedQuestionId = Literal["reproduces_on_clean_env", "symbol_in_lockfile", "ac_contradictory", "test_matches_spec",
                           "infra_error", "data_state", "code_compiles"]


class ClosedQuestionModel(Protocol):
    """The model only answers the FIXED closed questions; code aggregates them into a class."""

    def answer(self, questions: Sequence[tuple[ClosedQuestionId, str]], diagnostic: str,
               tenant_id: str = "", task_id: str = "") -> dict[ClosedQuestionId, ClosedAnswer]: ...
