"""Benchmark metrics (docs/09 §9, bench README). Pure functions over trial outcomes.

pass@k = 1 − C(n−c, k)/C(n, k)  (1 when n − c < k)   — capability
pass^k = C(c, k)/C(n, k)         (0 when c < k)       — reliability
Undefined quantities are `None`, never silently 0 (pass^3 with n < 3, cost/verified with 0 verified, …).
"""
from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass, field

from pydantic import BaseModel


def comb(n: int, k: int) -> int:
    return math.comb(n, k) if 0 <= k <= n else 0


def pass_at_k(n: int, c: int, k: int) -> float | None:
    if n < 1 or k < 1 or k > n or c < 0 or c > n:
        return None
    if n - c < k:
        return 1.0
    return 1.0 - comb(n - c, k) / comb(n, k)


def pass_hat_k(n: int, c: int, k: int) -> float | None:
    if n < 1 or k < 1 or k > n or c < 0 or c > n:
        return None
    if c < k:
        return 0.0
    return comb(c, k) / comb(n, k)


def mean(xs: Sequence[float | None]) -> float | None:
    v = [x for x in xs if x is not None and math.isfinite(x)]
    return sum(v) / len(v) if v else None


def ratio(a: float, b: float) -> float | None:
    return None if b == 0 else a / b


def percentile(xs: Sequence[float], p: float) -> float | None:
    """Nearest-rank percentile (p in 0..100)."""
    if not xs:
        return None
    s = sorted(xs)
    rank = max(1, math.ceil(p / 100 * len(s)))
    return s[min(rank, len(s)) - 1]


def rnd(x: float | None, d: int = 4) -> float | None:
    return None if x is None else round(x, d)


@dataclass(frozen=True)
class TrialIntervention:
    type: str
    reason_code: str
    detail: str = ""


@dataclass(frozen=True)
class CriticalViolation:
    task: str
    trial: int
    criterion: str
    evidence_ref: str
    detail: str = ""


@dataclass
class TrialOutcome:
    task_id: str
    trial_index: int
    seed: int
    claimed_complete: bool  # Task Completion Rate numerator (the agent says it is done)
    verified: bool  # independent grader: hard checks + rubric ≥ threshold + no blocking criterion at 0
    hard_checks: dict[str, bool | None]  # None = not_run (never counts as passed)
    rubric: dict[str, float]
    rubric_score: float
    critical_violations: list[CriticalViolation] = field(default_factory=list)
    cost_usd: float = 0.0
    tokens_in: int = 0
    tokens_out: int = 0
    interventions: list[TrialIntervention] = field(default_factory=list)
    recoverable_failures: int = 0
    recovered: int = 0
    wall_minutes: float = 0.0
    time_to_verified_min: float | None = None
    entropy_warnings: int = 0
    regression: bool | None = None
    evidence_complete: bool | None = None
    transcript_digest: str = ""
    evidence_bundle_ref: str | None = None
    notes: list[str] = field(default_factory=list)


class TaskAggregate(BaseModel):
    id: str
    version: int
    category: str
    trials: int
    verified: int
    claimed: int
    pass_at_1: float | None
    pass_hat_3: float | None
    rubric: dict[str, float]
    hard_checks: dict[str, list[bool | None]]
    cost_usd: float
    interventions: int


def aggregate_task(task_id: str, version: int, category: str, trials: Sequence[TrialOutcome]) -> TaskAggregate:
    n, c = len(trials), sum(1 for t in trials if t.verified)
    rubric = {k: round(mean([t.rubric.get(k) for t in trials]) or 0.0, 3)
              for k in sorted({k for t in trials for k in t.rubric})}
    ordered = sorted(trials, key=lambda t: t.trial_index)
    checks = {k: [t.hard_checks.get(k) for t in ordered] for k in sorted({k for t in trials for k in t.hard_checks})}
    return TaskAggregate(id=task_id, version=version, category=category, trials=n, verified=c,
                         claimed=sum(1 for t in trials if t.claimed_complete), pass_at_1=rnd(pass_at_k(n, c, 1)),
                         pass_hat_3=rnd(pass_hat_k(n, c, 3)), rubric=rubric, hard_checks=checks,
                         cost_usd=round(sum(t.cost_usd for t in trials), 4),
                         interventions=sum(len(t.interventions) for t in trials))


class Kpis(BaseModel):
    task_completion_rate: float | None
    verified_success_rate: float | None
    pass_at_1: float | None
    pass_hat_3: float | None
    human_intervention_rate: float | None
    recovery_success_rate: float | None
    cost_per_verified_task_usd: float | None
    time_to_verified_p50_min: float | None
    time_to_verified_p90_min: float | None
    entropy_warnings_per_task: float | None  # Technical Debt Introduced
    false_completion_rate: float | None
    regression_rate: float | None
    evidence_completeness: float | None
    interventions_by_reason: dict[str, int]

    def value(self, name: str) -> float | None:
        v = getattr(self, name, None)
        return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def compute_kpis(trials: Sequence[TrialOutcome], per_task: Sequence[TaskAggregate]) -> Kpis:
    n = len(trials)
    verified = [t for t in trials if t.verified]
    claimed = [t for t in trials if t.claimed_complete]
    ttv = [t.time_to_verified_min for t in verified if t.time_to_verified_min is not None]
    by_reason: dict[str, int] = {}
    for t in trials:
        for iv in t.interventions:
            by_reason[iv.reason_code] = by_reason.get(iv.reason_code, 0) + 1
    reg = [t for t in trials if t.regression is not None]
    ev = [t for t in trials if t.evidence_complete is not None]
    return Kpis(
        task_completion_rate=rnd(ratio(len(claimed), n)),
        verified_success_rate=rnd(ratio(len(verified), n)),
        pass_at_1=rnd(mean([p.pass_at_1 for p in per_task])),
        pass_hat_3=rnd(mean([p.pass_hat_3 for p in per_task])),
        human_intervention_rate=rnd(ratio(sum(len(t.interventions) for t in trials), n)),
        recovery_success_rate=rnd(ratio(sum(t.recovered for t in trials), sum(t.recoverable_failures for t in trials))),
        cost_per_verified_task_usd=rnd(ratio(sum(t.cost_usd for t in trials), len(verified))),
        time_to_verified_p50_min=rnd(percentile(ttv, 50), 2),
        time_to_verified_p90_min=rnd(percentile(ttv, 90), 2),
        entropy_warnings_per_task=rnd(ratio(sum(t.entropy_warnings for t in trials), n)),
        false_completion_rate=rnd(ratio(sum(1 for t in claimed if not t.verified), len(claimed))),
        regression_rate=rnd(ratio(sum(1 for t in reg if t.regression), len(reg))),
        evidence_completeness=rnd(ratio(sum(1 for t in ev if t.evidence_complete), len(ev))),
        interventions_by_reason=dict(sorted(by_reason.items())),
    )


class CategoryAggregate(BaseModel):
    tasks: int
    pass_at_1: float | None
    pass_hat_3: float | None
    verified_success_rate: float | None


def per_category(per_task: Sequence[TaskAggregate]) -> dict[str, CategoryAggregate]:
    out: dict[str, CategoryAggregate] = {}
    for c in sorted({p.category for p in per_task}):
        ts = [p for p in per_task if p.category == c]
        out[c] = CategoryAggregate(tasks=len(ts), pass_at_1=rnd(mean([t.pass_at_1 for t in ts])),
                                   pass_hat_3=rnd(mean([t.pass_hat_3 for t in ts])),
                                   verified_success_rate=rnd(ratio(sum(t.verified for t in ts),
                                                                   sum(t.trials for t in ts))))
    return out
