"""Recovery planner — the strategy column of docs/06 §6.1. Pure: (class, facts, context) ⇒ plan.
Never plans `repair_code` for ENV / TEST_DEFECT / POLICY / SPEC (NO_CODE_REPAIR_CLASSES)."""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field

from .types import (
    NO_FALLBACK_CODES,
    RETRYABLE_CODES,
    FailureClass,
    FailureMemoryHit,
    RecoveryKind,
    RecoveryPlan,
    RuleFacts,
    SourceLocation,
)

FC = FailureClass
RK = RecoveryKind

#: Default strategy per class (the table, before context-specific refinement).
RECOVERY_STRATEGY: dict[FailureClass, tuple[RecoveryKind, str, bool]] = {
    FC.SPEC: (RK.ASK_HUMAN, "Stop; route to Product Intelligence / Inbox. Do not modify code.", False),
    FC.CODE_COMPILE: (RK.REPAIR_CODE, "Repair loop with error locations as structured feedback.", True),
    FC.CODE_LOGIC: (RK.REPAIR_CODE, "Repair loop + failure-memory lookup.", True),
    FC.TEST_DEFECT: (RK.QUARANTINE_TEST, "Quarantine + flag the test; no production code change; reviewed test-fix "
                                         "task.", False),
    FC.ENV: (RK.RESET_ENV, "Reset sandbox / rebuild image / retry. Do not modify code.", False),
    FC.DATA: (RK.RESET_DATA, "Reset test data; verify migration order.", False),
    FC.DEPENDENCY_API: (RK.INJECT_CONTEXT, "Inject correct-version docs from KG / repository memory.", False),
    FC.TOOL: (RK.FALLBACK_BACKEND, "Per Tool Gateway error taxonomy (docs/03 §12.3).", False),
    FC.POLICY: (RK.STOP, "Never retry; ASK if legitimately askable, otherwise stop.", False),
    FC.MODEL: (RK.REBUILD_CONTEXT, "Rebuild context / switch model tier / compaction.", False),
    FC.BUDGET: (RK.ASK_HUMAN, "ASK for a budget extension or stop.", False),
    FC.UNKNOWN: (RK.ESCALATE, "Escalate with a diagnostic package.", False),
}


@dataclass
class PlanContext:
    facts: RuleFacts
    root_cause: str
    error_code: str | None = None
    memories: Sequence[FailureMemoryHit] = ()
    dependency: tuple[str, str | None] | None = None  # (package, version)
    failing_test_ids: Sequence[str] = ()
    signals: Sequence[str] = field(default_factory=list)


def _loc(loc: SourceLocation) -> str:
    pos = (f":{loc.line}" if loc.line is not None else "") + (f":{loc.column}" if loc.column is not None else "")
    return f"{loc.file}{pos}{f' {loc.code}' if loc.code else ''} — {loc.message}"


def plan_recovery(cls: FailureClass, ctx: PlanContext) -> RecoveryPlan:
    refs: list[str] = []
    validated = [m for m in ctx.memories if m.validated_fix is not None and m.similarity >= 0.8
                 and (m.cls is None or m.cls is cls)]
    note = ""
    if validated:
        v = validated[0]
        assert v.validated_fix is not None
        note = (f"\nValidated fix from failure memory ({v.memory_id}, similarity {v.similarity:.2f}): "
                f"{v.validated_fix.instructions}")
    for m in validated:
        assert m.validated_fix is not None
        refs += [f"memory:{m.memory_id}", *m.validated_fix.refs]
    tests = list(ctx.failing_test_ids)

    def plan(kind: RecoveryKind, text: str, extra: Sequence[str] = ()) -> RecoveryPlan:
        return RecoveryPlan(kind=kind, instructions=text, refs=[*refs, *extra])

    match cls:
        case FC.SPEC:
            return plan(RK.ASK_HUMAN, "Specification problem — do NOT modify code. Route to Product Intelligence / "
                                      f"Inbox for clarification. Root cause: {ctx.root_cause}")
        case FC.CODE_COMPILE:
            locs = ctx.facts.locations[:10]
            body = "\n".join(f"- {_loc(x)}" for x in locs) if locs else f"- {ctx.root_cause}"
            return plan(RK.REPAIR_CODE, "Fix the compile errors at these exact locations (do not suppress them with "
                                        f"@ts-ignore/any/eslint-disable/noqa):\n{body}{note}",
                        [f"file:{x.file}{f'#L{x.line}' if x.line is not None else ''}" for x in locs])
        case FC.CODE_LOGIC:
            return plan(RK.REPAIR_CODE, "Behaviour defect reproduced on a clean environment. Fix production code so "
                                        "the failing tests pass; do not weaken, skip or rewrite the assertions. "
                                        f"Failing: {', '.join(tests) or ctx.root_cause}{note}",
                        [f"test:{t}" for t in tests])
        case FC.TEST_DEFECT:
            return plan(RK.QUARANTINE_TEST, f"Test is flaky/defective — quarantine and flag "
                                            f"{', '.join(tests) or 'the failing test'}; do NOT modify production code; "
                                            "open a test-fix task that requires review.",
                        [f"test:{t}" for t in tests])
        case FC.ENV:
            return plan(RK.RESET_ENV, f"Environment failure ({ctx.root_cause}). Reset the sandbox / rebuild the image "
                                      "and retry. Do NOT modify code.")
        case FC.DATA:
            cons = f" Constraint: {ctx.facts.constraint}." if ctx.facts.constraint else ""
            return plan(RK.RESET_DATA, f"Test-data failure ({ctx.root_cause}). Reset fixtures/seed data and verify "
                                       f"migration order before retrying.{cons}")
        case FC.DEPENDENCY_API:
            dep = ctx.dependency
            extra: list[str] = []
            label = ""
            if dep is not None:
                label = f"{dep[0]}{f'@{dep[1]}' if dep[1] else ''}"
                extra = [f"kg:dependency/{label}", f"docs:{label}"]
            return plan(RK.INJECT_CONTEXT, "The code uses an API that does not exist in the pinned dependency"
                                           f"{f' ({label})' if label else ''}. Use only symbols documented for the "
                                           "locked version; do not add or upgrade dependencies without approval. "
                                           f"Root cause: {ctx.root_cause}{note}", extra)
        case FC.TOOL:
            code = ctx.error_code
            if code in NO_FALLBACK_CODES:
                if code == "BAD_INPUT":
                    return plan(RK.INJECT_CONTEXT, "Tool rejected the input (BAD_INPUT). Re-read the tool schema and "
                                                   "correct the arguments; no backend fallback.", ["tool:schema"])
                return plan(RK.ASK_HUMAN, f"Tool requires human action ({code}); no backend fallback.")
            if code in RETRYABLE_CODES:
                return plan(RK.FALLBACK_BACKEND, f"Retryable tool error ({code}): retry with backoff, then fall back "
                                                 "to the next healthy backend.")
            return plan(RK.FALLBACK_BACKEND, f"Final tool error{f' ({code})' if code else ''}: try the next healthy "
                                             "backend for the same capability; escalate if none.")
        case FC.POLICY:
            if ctx.facts.policy_askable:
                return plan(RK.ASK_HUMAN, f"Policy requires approval/consent: {ctx.root_cause}. Do not retry; request "
                                          "approval via Inbox.")
            return plan(RK.STOP, f"Denied by policy: {ctx.root_cause}. Do not retry or route around the denial.")
        case FC.MODEL:
            issue = ctx.facts.model_issue
            if issue == "refusal":
                return plan(RK.SWITCH_MODEL, "Model refused; switch model tier/vendor with the same task contract.")
            if issue == "loop":
                return plan(RK.REBUILD_CONTEXT, "Model is looping; compact and rebuild the context package with a "
                                                "fresh plan.")
            if issue == "malformed_output":
                return plan(RK.SWITCH_MODEL, "Model output malformed/truncated; retry on a stronger tier with "
                                             "structured-output enforcement.")
            return plan(RK.REBUILD_CONTEXT, "Context overflow; compact (checkpoint Working Memory) and rebuild a leaner "
                                            "context package.")
        case FC.BUDGET:
            return plan(RK.ASK_HUMAN, "Budget exhausted; ASK for an extension or stop.")
        case _:
            return plan(RK.ESCALATE, "Could not attribute the failure with sufficient confidence. Escalating with "
                                     f"diagnostic package (signals: {', '.join(ctx.signals) or 'none'}).")
