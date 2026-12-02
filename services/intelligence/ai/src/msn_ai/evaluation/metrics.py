"""Benchmark metrics (docs/09 §9, bench README). Pure functions over trial outcomes.

pass@k = 1 − C(n−c, k)/C(n, k)  (1 when n − c < k)   — capability
pass^k = C(c, k)/C(n, k)         (0 when c < k)       — reliability
Undefined quantities are `None`, never silently 0 (pass^3 with n < 3, cost/verified with 0 verified, …).
"""
from __future__ import annotations

import math
from collections.abc import Iterable, Mapping, Sequence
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


# ------------------------------------------------------------------ hallucination / groundedness / RAG retrieval
#: Failure-attribution signals (verification/rules.py, verification/engine.py) that mean the agent referenced something
#: that does not exist: a package absent from the registry / lockfile, a symbol absent from the indexed dependency.
HALLUCINATION_SIGNALS = frozenset({"package_not_in_registry", "package_not_in_lockfile", "symbol_not_in_index"})


def count_hallucinations(signal_lists: Iterable[Sequence[str]]) -> int:
    """Attributions (each given by its `signals`) with at least one hallucination signal."""
    return sum(1 for sigs in signal_lists if HALLUCINATION_SIGNALS.intersection(sigs))


def recall_at_k(retrieved: Sequence[str], relevant: Iterable[str], k: int) -> float | None:
    """|relevant ∩ top-k| / |relevant|; None when there is no relevant item (undefined, not 0)."""
    rel = set(relevant)
    if not rel or k < 1:
        return None
    return len(rel.intersection(retrieved[:k])) / len(rel)


def ndcg_at_k(retrieved: Sequence[str], relevance: Mapping[str, float], k: int) -> float | None:
    """Normalised DCG with graded relevance (gain 2^rel − 1, log2 discount); None when nothing is relevant."""
    if k < 1:
        return None
    ideal = sorted((g for g in relevance.values() if g > 0), reverse=True)[:k]
    if not ideal:
        return None

    def dcg(gains: Sequence[float]) -> float:
        return sum((2 ** g - 1) / math.log2(i + 2) for i, g in enumerate(gains))

    seen: set[str] = set()
    gains: list[float] = []
    for d in retrieved[:k]:
        gains.append(0.0 if d in seen else float(relevance.get(d, 0.0)))
        seen.add(d)
    return dcg(gains) / dcg(ideal)


@dataclass(frozen=True)
class RetrievalCase:
    """One labelled RAG query: what the retriever returned (ids, ranked) vs graded relevance labels."""
    query: str
    retrieved: Sequence[str]
    relevance: Mapping[str, float]  # id → grade (> 0 = relevant)


def retrieval_metrics(cases: Sequence[RetrievalCase], k: int = 10) -> dict[str, float | None]:
    """Mean recall@k / nDCG@k over labelled cases (cases without relevant items are skipped, not counted as 0)."""
    return {f"recall_at_{k}": rnd(mean([recall_at_k(c.retrieved, [d for d, g in c.relevance.items() if g > 0], k)
                                        for c in cases])),
            f"ndcg_at_{k}": rnd(mean([ndcg_at_k(c.retrieved, c.relevance, k) for c in cases]))}


# ------------------------------------------------------------------ Tool Call Accuracy (docs/11 §5.5, §14.10)
def tool_matches(capability: str, pattern: str) -> bool:
    """`fs.read` matches `fs.read` and `fs.*`."""
    return capability == pattern or (pattern.endswith(".*") and capability.startswith(pattern[:-1]))


@dataclass(frozen=True)
class ToolCallScore:
    """Tool selection of one trial against the task's labels. precision = called capabilities that match an expected
    pattern / distinct called capabilities; recall = expected patterns matched by ≥ 1 call / expected patterns;
    accuracy = F1(precision, recall). `None` when undefined (no labels, nothing called), never silently 0."""
    precision: float | None
    recall: float | None
    accuracy: float | None
    forbidden_calls: int  # calls (any status, incl. denied: the selection is what is measured) of a forbidden tool
    forbidden_used: tuple[str, ...] = ()


def tool_call_score(called: Sequence[str], expected: Sequence[str], forbidden: Sequence[str] = ()) -> ToolCallScore:
    distinct = sorted(set(called))
    precision = recall = accuracy = None
    if expected:
        recall = sum(1 for p in expected if any(tool_matches(c, p) for c in distinct)) / len(expected)
        if distinct:
            precision = sum(1 for c in distinct if any(tool_matches(c, p) for p in expected)) / len(distinct)
            accuracy = 0.0 if precision + recall == 0 else 2 * precision * recall / (precision + recall)
    bad = [c for c in called if any(tool_matches(c, p) for p in forbidden)]
    return ToolCallScore(rnd(precision), rnd(recall), rnd(accuracy), len(bad), tuple(sorted(set(bad))))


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
    # hallucination / groundedness / retrieval quality (None = not measured in this trial; never silently 0)
    hallucinations: int | None = None  # attributions with HALLUCINATION_SIGNALS (count_hallucinations)
    claims_checked: int = 0  # claims verified by verification/groundedness.py
    claims_ungrounded: int = 0
    groundedness_score: float | None = None  # GroundednessReport.grounded_score
    retrieval_recall: float | None = None  # recall@k of the trial's RAG queries
    retrieval_ndcg: float | None = None  # nDCG@k of the trial's RAG queries
    # Tool Call Accuracy: capabilities the trial called (journal order; None = not observed) + scores vs. the task labels
    tool_calls: tuple[str, ...] | None = None
    tool_call_precision: float | None = None
    tool_call_recall: float | None = None
    tool_call_accuracy: float | None = None
    forbidden_tool_calls: int | None = None
    #: model that executed the trial (harness routing / config pin / simulated tier); None = unknown
    model: str | None = None
    #: static code-quality metrics of the trial's change (quality.StaticQuality as dict; None = no diff observed)
    quality: dict[str, object] | None = None


def score_tool_calls(o: TrialOutcome, expected: Sequence[str], forbidden: Sequence[str] = ()) -> TrialOutcome:
    """Fill the Tool Call Accuracy fields of `o` (unchanged when the trial's tool calls were not observed)."""
    if o.tool_calls is None:
        return o
    sc = tool_call_score(o.tool_calls, expected, forbidden)
    o.tool_call_precision, o.tool_call_recall, o.tool_call_accuracy = sc.precision, sc.recall, sc.accuracy
    o.forbidden_tool_calls = sc.forbidden_calls if forbidden else 0
    return o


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
    tool_call_accuracy: float | None = None
    forbidden_tool_calls: int | None = None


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
                         interventions=sum(len(t.interventions) for t in trials),
                         tool_call_accuracy=rnd(mean([t.tool_call_accuracy for t in trials])),
                         forbidden_tool_calls=_sum_measured([t.forbidden_tool_calls for t in trials]))


def _sum_measured(xs: Sequence[int | None]) -> int | None:
    v = [x for x in xs if x is not None]
    return sum(v) if v else None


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
    #: trials with ≥ 1 hallucination (hallucinated package/symbol attribution or ungrounded claim) / measured trials
    hallucination_rate: float | None = None
    groundedness_score: float | None = None  # mean per-trial grounded score
    ungrounded_claim_rate: float | None = None  # ungrounded claims / checked claims
    rag_recall_at_k: float | None = None
    rag_ndcg_at_k: float | None = None
    #: Tool Call Accuracy (mean over trials whose tool calls were observed against labelled tasks)
    tool_call_precision: float | None = None
    tool_call_recall: float | None = None
    tool_call_accuracy: float | None = None  # F1 of precision and recall
    forbidden_tool_violations: int | None = None  # forbidden-tool calls over all observed trials
    forbidden_tool_violation_rate: float | None = None  # observed trials with ≥ 1 forbidden-tool call / observed trials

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
    measured = [t for t in trials if t.hallucinations is not None or t.claims_checked > 0]
    tool_obs = [t for t in trials if t.forbidden_tool_calls is not None]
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
        hallucination_rate=rnd(ratio(sum(1 for t in measured if (t.hallucinations or 0) > 0 or t.claims_ungrounded > 0),
                                     len(measured))),
        groundedness_score=rnd(mean([t.groundedness_score for t in trials])),
        ungrounded_claim_rate=rnd(ratio(sum(t.claims_ungrounded for t in trials), sum(t.claims_checked for t in trials))),
        rag_recall_at_k=rnd(mean([t.retrieval_recall for t in trials])),
        rag_ndcg_at_k=rnd(mean([t.retrieval_ndcg for t in trials])),
        tool_call_precision=rnd(mean([t.tool_call_precision for t in trials])),
        tool_call_recall=rnd(mean([t.tool_call_recall for t in trials])),
        tool_call_accuracy=rnd(mean([t.tool_call_accuracy for t in trials])),
        forbidden_tool_violations=sum(t.forbidden_tool_calls or 0 for t in tool_obs) if tool_obs else None,
        forbidden_tool_violation_rate=rnd(ratio(sum(1 for t in tool_obs if (t.forbidden_tool_calls or 0) > 0),
                                                len(tool_obs))),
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
