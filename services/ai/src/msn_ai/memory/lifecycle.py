"""Lifecycle rules (docs/07 §6, §9; docs/03 §10.3): transition enforcement and per-form/domain retention
(TTL, revalidation, decay/archive, candidate max age)."""
from __future__ import annotations

from dataclasses import dataclass, field

from .errors import MemoryError
from .types import MEMORY_TRANSITIONS, LifecycleStatus, MemoryDomain, MemoryForm

ACTIVE_STATUSES: tuple[LifecycleStatus, ...] = (LifecycleStatus.CANDIDATE, LifecycleStatus.OBSERVED,
                                                LifecycleStatus.VALIDATED, LifecycleStatus.APPROVED)
TERMINAL_STATUSES: tuple[LifecycleStatus, ...] = (LifecycleStatus.SUPERSEDED, LifecycleStatus.REJECTED,
                                                  LifecycleStatus.RETIRED)
INJECTABLE_STATUSES: tuple[LifecycleStatus, ...] = (LifecycleStatus.VALIDATED, LifecycleStatus.APPROVED)


def can_transition(frm: LifecycleStatus, to: LifecycleStatus) -> bool:
    return to in MEMORY_TRANSITIONS[frm]


def assert_transition(frm: LifecycleStatus, to: LifecycleStatus) -> None:
    if not can_transition(frm, to):
        allowed = ", ".join(s.value for s in MEMORY_TRANSITIONS[frm]) or "none"
        raise MemoryError("ILLEGAL_TRANSITION", f"Illegal memory transition {frm.value} → {to.value} (allowed: {allowed})")


def retirement_status(frm: LifecycleStatus) -> LifecycleStatus | None:
    """Terminal status used when a memory must leave the active set (forget / revalidation failure / archive)."""
    if can_transition(frm, LifecycleStatus.RETIRED):
        return LifecycleStatus.RETIRED
    if can_transition(frm, LifecycleStatus.REJECTED):
        return LifecycleStatus.REJECTED
    return None


@dataclass(frozen=True)
class RetentionRule:
    ttl_days: float | None = None
    until_task_end: bool = False
    revalidate_days: float | None = None
    decay_after_days: float | None = None
    archive_after_days: float | None = None


@dataclass(frozen=True)
class RetentionPolicy:
    by_form: dict[MemoryForm, RetentionRule] = field(default_factory=dict)
    by_domain: dict[MemoryDomain, RetentionRule] = field(default_factory=dict)
    #: candidates/observed not validated within N days are rejected (docs/07 §9 Reject).
    candidate_max_age_days: float = 30


DEFAULT_RETENTION = RetentionPolicy(
    by_form={
        MemoryForm.WORKING: RetentionRule(until_task_end=True),
        MemoryForm.SENSORY: RetentionRule(ttl_days=30),
    },
    by_domain={
        MemoryDomain.ENVIRONMENT: RetentionRule(revalidate_days=7),
        MemoryDomain.REPOSITORY: RetentionRule(revalidate_days=30),
        MemoryDomain.LEARNING: RetentionRule(decay_after_days=60, archive_after_days=90),
        MemoryDomain.STRATEGIC: RetentionRule(decay_after_days=120, archive_after_days=180),
    },
    candidate_max_age_days=30,
)


def _fmt(x: float) -> str:
    return str(int(x)) if float(x).is_integer() else str(x)


def retention_for(form: MemoryForm, domain: MemoryDomain,
                  policy: RetentionPolicy = DEFAULT_RETENTION) -> tuple[RetentionRule, str]:
    d = policy.by_domain.get(domain, RetentionRule())
    f = policy.by_form.get(form, RetentionRule())
    rule = RetentionRule(
        ttl_days=f.ttl_days if f.ttl_days is not None else d.ttl_days,
        until_task_end=f.until_task_end or d.until_task_end,
        revalidate_days=f.revalidate_days if f.revalidate_days is not None else d.revalidate_days,
        decay_after_days=f.decay_after_days if f.decay_after_days is not None else d.decay_after_days,
        archive_after_days=f.archive_after_days if f.archive_after_days is not None else d.archive_after_days,
    )
    parts: list[str] = []
    if rule.until_task_end:
        parts.append("task-end")
    if rule.ttl_days is not None:
        parts.append(f"ttl:{_fmt(rule.ttl_days)}d")
    if rule.revalidate_days is not None:
        parts.append(f"revalidate:{_fmt(rule.revalidate_days)}d")
    if rule.archive_after_days is not None:
        decay = rule.decay_after_days if rule.decay_after_days is not None else rule.archive_after_days
        parts.append(f"decay:{_fmt(decay)}d/archive:{_fmt(rule.archive_after_days)}d")
    return rule, ";".join(parts) if parts else "default"
