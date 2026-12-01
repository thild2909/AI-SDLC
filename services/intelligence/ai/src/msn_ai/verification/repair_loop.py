"""Repair-loop controller (docs/06 §5.2 + §6.2 step 5). Rules, checked in order:

0. No retry without an attribution (invariant: "no retry without failure attribution") ⇒ refuse (raise).
1. Never `repair_code` for ENV / TEST_DEFECT / POLICY / SPEC (defence in depth over the planner) ⇒ escalate.
2. Terminal plans (stop / ask_human / escalate) pass through.
3. Max loops per tier (T0–T1 3, T2 4, T3+ 2; a contract may lower, never raise) ⇒ escalate.
4. Same class + same root cause as the previous attempt with an unchanged workspace fingerprint ⇒ escalate
   (unknown fingerprints count as unchanged: progress must be demonstrated, not assumed).
5. "Stop after 2 failed fixes" per root cause ⇒ escalate.
"""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Literal

from ..core.vocabulary import RiskTier
from .types import NO_CODE_REPAIR_CLASSES, TIER_REPAIR_LOOPS, AttributionRecord, RecoveryKind, RecoveryPlan

#: Recovery kinds that consume a repair loop (automated attempt followed by a re-run).
LOOP_KINDS = frozenset({RecoveryKind.REPAIR_CODE, RecoveryKind.INJECT_CONTEXT, RecoveryKind.RESET_ENV,
                        RecoveryKind.QUARANTINE_TEST, RecoveryKind.RESET_DATA, RecoveryKind.FALLBACK_BACKEND,
                        RecoveryKind.SWITCH_MODEL, RecoveryKind.REBUILD_CONTEXT})
MAX_FAILED_FIXES_PER_ROOT_CAUSE = 2

RepairAction = Literal["recover", "ask_human", "stop", "escalate"]
RepairReason = Literal["recoverable", "terminal_plan", "repair_limit", "no_progress", "failed_fixes_per_root_cause",
                       "invariant_violation"]


class NoAttributionError(RuntimeError):
    """Raised when a retry is requested without a failure attribution."""


@dataclass(frozen=True)
class RepairDecision:
    action: RepairAction
    reason: RepairReason
    plan: RecoveryPlan
    loops_used: int
    max_loops: int
    message: str


def _escalate(text: str, refs: Sequence[str] = ()) -> RecoveryPlan:
    return RecoveryPlan(kind=RecoveryKind.ESCALATE, instructions=text, refs=list(refs))


def decide_repair(attribution: AttributionRecord | None, history: Sequence[AttributionRecord], tier: RiskTier,
                  max_loops: int | None = None) -> RepairDecision:
    att = attribution
    if att is None:
        raise NoAttributionError("Refusing to retry without a failure attribution "
                                 "(invariant: no retry before attribution)")
    tier_max = TIER_REPAIR_LOOPS[RiskTier(tier)]
    limit = min(tier_max, max_loops) if max_loops is not None and max_loops > 0 else tier_max
    hist = sorted((h for h in history if h.attribution_id != att.attribution_id and h.task_id == att.task_id),
                  key=lambda h: (h.attempt, h.created_at))
    used = sum(1 for h in hist if h.recovery_plan.kind in LOOP_KINDS)

    def d(action: RepairAction, reason: RepairReason, plan: RecoveryPlan, msg: str) -> RepairDecision:
        return RepairDecision(action, reason, plan, used, limit, msg)

    kind = att.recovery_plan.kind
    if kind is RecoveryKind.REPAIR_CODE and att.cls in NO_CODE_REPAIR_CLASSES:
        return d("escalate", "invariant_violation",
                 _escalate(f"Refused: code repair is forbidden for {att.cls.value} failures"),
                 f"repair_code is never allowed for {att.cls.value}")
    if kind in (RecoveryKind.STOP, RecoveryKind.ASK_HUMAN, RecoveryKind.ESCALATE):
        return d(kind.value, "terminal_plan", att.recovery_plan, f"{att.cls.value}: {kind.value}")  # type: ignore[arg-type]
    if used >= limit:
        return d("escalate", "repair_limit",
                 _escalate(f"Repair limit reached ({used}/{limit} for {tier}); hand over to a human with the "
                           "attribution history.", [f"fa:{h.attribution_id}" for h in hist]),
                 f"repair limit {limit} reached")
    prev = hist[-1] if hist else None
    if (prev is not None and prev.cls is att.cls and prev.root_cause_key == att.root_cause_key
            and _same_workspace(prev.workspace_fingerprint, att.workspace_fingerprint)):
        return d("escalate", "no_progress",
                 _escalate(f"Same {att.cls.value} root cause twice in a row without workspace change: "
                           f"{att.root_cause}", [f"fa:{prev.attribution_id}"]), "no progress between attempts")
    failed = sum(1 for h in hist if h.root_cause_key == att.root_cause_key and h.recovery_plan.kind in LOOP_KINDS)
    if failed >= MAX_FAILED_FIXES_PER_ROOT_CAUSE:
        return d("escalate", "failed_fixes_per_root_cause",
                 _escalate(f"Stopped after {failed} failed fixes for root cause: {att.root_cause}"),
                 f"{failed} failed fixes for the same root cause")
    return d("recover", "recoverable", att.recovery_plan, f"{att.cls.value} → {kind.value} (loop {used + 1}/{limit})")


def _same_workspace(a: str | None, b: str | None) -> bool:
    if a is None or b is None:
        return True
    return a == b
