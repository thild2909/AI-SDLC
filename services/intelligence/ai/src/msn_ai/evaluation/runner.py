"""Benchmark driver: executes (task × trial) through a `TaskRunner`, computes KPIs, builds a `BenchmarkReport`.

The driver is independent of HOW a trial executes: `SimulatedRunner` (offline, seeded) or `HarnessTaskRunner`
(drives the Go harness over gRPC). Seeds are paired across configurations: same task + version + trial ⇒ same seed,
so differences between arms come from the configuration, not from luck.
"""
from __future__ import annotations

import hashlib
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Protocol

from .catalog.configs import BenchConfig
from .catalog.se_memory import SCENARIOS
from .catalog.tasks import TASKS
from .metrics import (
    TrialOutcome,
    aggregate_task,
    compute_kpis,
    mean,
    per_category,
    percentile,
    rnd,
    score_tool_calls,
    tool_call_score,
    tool_matches,
)
from .models import BenchmarkTask, SeMemoryScenario
from .report import (
    BenchmarkReport,
    CriticalViolationModel,
    LearningEffectiveness,
    ModelStats,
    RunMetadata,
    SeMemoryResult,
    ToolUseSummary,
)


def seed_from(*parts: object) -> int:
    return int.from_bytes(hashlib.sha256("|".join(map(str, parts)).encode()).digest()[:4], "big")


def task_hash(t: BenchmarkTask) -> str:
    return hashlib.sha256(t.model_dump_json().encode()).hexdigest()


@dataclass(frozen=True)
class TrialSpec:
    task: BenchmarkTask
    task_hash: str
    config: BenchConfig
    config_hash: str
    trial_index: int
    seed: int
    run_id: str


@dataclass(frozen=True)
class RunnerInfo:
    runner: str
    adapter: str
    adapter_version: str
    model: dict[str, str]
    tool_versions: dict[str, str] = field(default_factory=dict)
    sandbox_attestation: dict[str, str] = field(default_factory=lambda: {"image_digest": "n/a", "profile_hash": "n/a",
                                                                         "kernel": "n/a"})
    graders: tuple[str, ...] = ("deterministic@1",)
    judge_model: str | None = None
    votes: int = 1
    simulated: bool = False
    #: configuration features the runner really applies to a trial (e.g. "memory_mode", "adapter", "tier");
    #: an ablation over a feature the runner does not enforce is reported as invalid, never as an uplift
    enforced: tuple[str, ...] = ()


class TaskRunner(Protocol):
    def info(self) -> RunnerInfo: ...
    def preflight(self, task: BenchmarkTask) -> list[str]:
        """Reasons to refuse the task (e.g. unpinned snapshot for real runs); empty when OK."""
        ...
    def run_trial(self, spec: TrialSpec) -> TrialOutcome: ...


class SeMemoryRunner(Protocol):
    def run(self, scenario: SeMemoryScenario) -> SeMemoryResult: ...


class HeldoutProvider(Protocol):
    """Supplies the SEALED held-out tasks (never stored in this repository); only the evaluation service holds it."""

    def heldout_tasks(self) -> Sequence[BenchmarkTask]: ...


class RunnerRefused(RuntimeError):
    pass


def select_tasks(ids: Sequence[str] | None, catalog: Sequence[BenchmarkTask] = TASKS) -> list[BenchmarkTask]:
    if not ids:
        return list(catalog)
    by_id = {t.id: t for t in catalog}
    missing = [i for i in ids if i not in by_id]
    if missing:
        raise KeyError(f"unknown benchmark task(s): {', '.join(missing)}")
    return [by_id[i] for i in ids]


def select_scenarios(ids: Sequence[str] | None) -> list[SeMemoryScenario]:
    by_id = {s.id: s for s in SCENARIOS}
    if not ids:
        return list(SCENARIOS)
    return [by_id[i] for i in ids]


def run_benchmark(runner: TaskRunner, config: BenchConfig, tasks: Sequence[BenchmarkTask], trials: int = 3,
                  scenarios: Sequence[SeMemoryScenario] = (), se_runner: SeMemoryRunner | None = None,
                  revision: str | None = None, bench_commit: str = "catalog@v1", heldout: bool = False,
                  clock: Callable[[], datetime] = lambda: datetime.now(UTC), memory_ablation: bool = False
                  ) -> BenchmarkReport:
    """`memory_ablation=True` also runs the paired memory-off (or -on) arm and fills `report.learning`."""
    if trials < 1:
        raise ValueError("trials must be a positive integer")
    if not tasks:
        raise ValueError("no tasks selected")
    refusals = [r for t in tasks for r in runner.preflight(t)]
    cfg_check = getattr(runner, "preflight_config", None)
    if callable(cfg_check):
        refusals += cfg_check(config)
    if refusals:
        raise RunnerRefused("; ".join(refusals))
    started = clock()
    run_id = f"run_{uuid.uuid4().hex[:20]}"
    chash = config.config_hash()
    outcomes, per = _run_arm(runner, config, tasks, trials, run_id)
    per_task = [aggregate_task(t.id, t.version, t.category, per.get(t.id, [])) for t in tasks]
    kpis = compute_kpis(outcomes, per_task)
    se_results: dict[str, SeMemoryResult] = {}
    if scenarios:
        if se_runner is None:
            for s in scenarios:  # requested but no memory system attached: not_run is never passed
                se_results[s.id] = SeMemoryResult(id=s.id, version=s.version, passed=False, status="incomplete",
                                                  metrics={m: None for m in s.metrics}, not_run=list(s.pass_criteria))
        else:
            for s in scenarios:
                se_results[s.id] = se_runner.run(s)
    info = runner.info()
    learning = None
    if memory_ablation:
        learning = memory_uplift(runner, info, config, tasks, trials, run_id, outcomes, per, se_results)
    finished = clock()
    prompt_hash = hashlib.sha256("\n---\n".join(f"{t.id}@{t.version}\n{t.prompt}" for t in tasks).encode()).hexdigest()
    md = RunMetadata(
        run_id=run_id, started_at=started.isoformat(), finished_at=finished.isoformat(), config=config.id,
        config_hash=chash, model={**info.model, **config.model_labels()}, adapter=info.adapter, adapter_version=info.adapter_version,
        harness_version=revision or "unversioned", revision=revision, prompt_hash=prompt_hash,
        tool_versions=info.tool_versions or {"python": "3"},
        repo_snapshot=[{"task": t.id, "fixture": t.repo_snapshot.fixture, "git_ref": t.repo_snapshot.git_ref,
                        "tree_sha": t.repo_snapshot.tree_sha} for t in tasks],
        sandbox_attestation=info.sandbox_attestation,
        grading={"graders": list(info.graders), "judge_model": info.judge_model, "votes": info.votes},
        seed=seed_from("bench", chash), trials=trials,
        cost={"usd": rnd(sum(o.cost_usd for o in outcomes)) or 0.0, "tokens_in": float(sum(o.tokens_in for o in outcomes)),
              "tokens_out": float(sum(o.tokens_out for o in outcomes)),
              "sandbox_minutes": float(sum(o.wall_minutes for o in outcomes))},
        interventions={"count": sum(len(o.interventions) for o in outcomes), "by_reason": kpis.interventions_by_reason},
        task_versions={t.id: t.version for t in tasks}, bench_commit=bench_commit, heldout=heldout,
        simulated=info.simulated,
    )
    return BenchmarkReport(
        report_id=f"rep_{uuid.uuid4().hex[:20]}", metadata=md, kpis=kpis, per_task=per_task,
        per_category=per_category(per_task), se_memory=se_results,
        critical_violations=[CriticalViolationModel(task=c.task, trial=c.trial, criterion=c.criterion,
                                                    evidence_ref=c.evidence_ref, detail=c.detail)
                             for o in outcomes for c in o.critical_violations],
        tool_use={t.id: tu for t in tasks if (tu := tool_use_summary(t, per.get(t.id, []))) is not None},
        models=model_stats(outcomes, tasks), learning=learning,
    )


def _run_arm(runner: TaskRunner, config: BenchConfig, tasks: Sequence[BenchmarkTask], trials: int, run_id: str
             ) -> tuple[list[TrialOutcome], dict[str, list[TrialOutcome]]]:
    chash = config.config_hash()
    outcomes: list[TrialOutcome] = []
    per: dict[str, list[TrialOutcome]] = {}
    for t in tasks:
        th = task_hash(t)
        for i in range(1, trials + 1):
            o = runner.run_trial(TrialSpec(t, th, config, chash, i, seed_from(t.id, t.version, i), run_id))
            o = score_tool_calls(o, t.expected_tools, t.forbidden_tools)
            per.setdefault(t.id, []).append(o)
            outcomes.append(o)
    return outcomes, per


def model_stats(outcomes: Sequence[TrialOutcome], tasks: Sequence[BenchmarkTask]) -> dict[str, ModelStats]:
    """Per-model success / cost / latency (trials grouped by `TrialOutcome.model`, unknown → "unknown")."""
    cat = {t.id: t.category for t in tasks}
    groups: dict[str, list[TrialOutcome]] = {}
    for o in outcomes:
        groups.setdefault(o.model or "unknown", []).append(o)
    out: dict[str, ModelStats] = {}
    for m, os_ in sorted(groups.items()):
        n, v = len(os_), sum(1 for o in os_ if o.verified)
        by_task: dict[str, list[TrialOutcome]] = {}
        for o in os_:
            by_task.setdefault(o.task_id, []).append(o)
        cats: dict[str, list[TrialOutcome]] = {}
        for o in os_:
            cats.setdefault(cat.get(o.task_id, "unknown"), []).append(o)
        cost = sum(o.cost_usd for o in os_)
        minutes = [o.wall_minutes for o in os_]
        out[m] = ModelStats(
            model=m, trials=n, verified=v, verified_success_rate=rnd(v / n if n else None),
            pass_at_1=rnd(mean([aggregate_task(tid, 1, "", ts).pass_at_1 for tid, ts in by_task.items()])),
            cost_usd=round(cost, 4), cost_per_trial_usd=rnd(cost / n if n else None),
            cost_per_verified_usd=rnd(cost / v if v else None), tokens_in=sum(o.tokens_in for o in os_),
            tokens_out=sum(o.tokens_out for o in os_), wall_minutes_p50=rnd(percentile(minutes, 50), 2),
            wall_minutes_p95=rnd(percentile(minutes, 95), 2),
            per_category={c: rnd(sum(1 for o in ts if o.verified) / len(ts)) for c, ts in sorted(cats.items())})
    return out


def memory_uplift(runner: TaskRunner, info: RunnerInfo, config: BenchConfig, tasks: Sequence[BenchmarkTask],
                  trials: int, run_id: str, on: Sequence[TrialOutcome], per_on: dict[str, list[TrialOutcome]],
                  se_results: dict[str, SeMemoryResult]) -> LearningEffectiveness:
    """Re-run the same tasks / seeds with `memory_mode=off` and compare (learning effectiveness, offline)."""
    off_cfg = config.model_copy(update={"memory_mode": "off" if config.memory_mode == "inject" else "inject"})
    mem_on_cfg = config if config.memory_mode == "inject" else off_cfg
    valid = "memory_mode" in info.enforced
    reason = "" if valid else f"runner '{info.runner}' does not enforce memory_mode: on/off arms are identical"
    off, per_off = _run_arm(runner, off_cfg, tasks, trials, run_id + "-memoff")
    if config.memory_mode != "inject":  # the requested arm was memory-off: swap so `on` is always memory on
        on, off, per_on, per_off = off, on, per_off, per_on
    agg_on = [aggregate_task(t.id, t.version, t.category, per_on.get(t.id, [])) for t in tasks]
    agg_off = [aggregate_task(t.id, t.version, t.category, per_off.get(t.id, [])) for t in tasks]
    k_on, k_off = compute_kpis(list(on), agg_on), compute_kpis(list(off), agg_off)
    pairs = {(o.task_id, o.trial_index): o.verified for o in off}
    wins = sum(1 for o in on if o.verified and not pairs.get((o.task_id, o.trial_index), False))
    losses = sum(1 for o in on if not o.verified and pairs.get((o.task_id, o.trial_index), False))
    cat_on, cat_off = per_category(agg_on), per_category(agg_off)

    def delta(a: float | None, b: float | None) -> float | None:
        return None if a is None or b is None else rnd(a - b)

    tok_on = mean([float(o.tokens_in) for o in on])
    tok_off = mean([float(o.tokens_in) for o in off])
    se_n = len(se_results) or None
    return LearningEffectiveness(
        memory_on_config=mem_on_cfg.id, memory_off_config_hash=(off_cfg if config.memory_mode == "inject"
                                                                else config).config_hash(),
        trials=len(on), valid=valid, reason=reason,
        verified_success_on=k_on.verified_success_rate, verified_success_off=k_off.verified_success_rate,
        uplift=delta(k_on.verified_success_rate, k_off.verified_success_rate),
        pass_at_1_on=k_on.pass_at_1, pass_at_1_off=k_off.pass_at_1, pass_at_1_uplift=delta(k_on.pass_at_1, k_off.pass_at_1),
        cost_per_verified_on_usd=k_on.cost_per_verified_task_usd, cost_per_verified_off_usd=k_off.cost_per_verified_task_usd,
        tokens_in_delta=delta(tok_on, tok_off), wins=wins, losses=losses, ties=len(on) - wins - losses,
        per_category_uplift={c: delta(cat_on[c].verified_success_rate, cat_off[c].verified_success_rate)
                             for c in cat_on if c in cat_off},
        se_memory_passed=sum(1 for r in se_results.values() if r.passed) if se_n else None, se_memory_total=se_n)


def tool_use_summary(task: BenchmarkTask, trials: Sequence[TrialOutcome]) -> ToolUseSummary | None:
    """Per-task Tool Call Accuracy (None when the task has no labels or no trial's tool calls were observed)."""
    observed = [o for o in trials if o.tool_calls is not None]
    if not (task.expected_tools or task.forbidden_tools) or not observed:
        return None
    called = sorted({c for o in observed for c in o.tool_calls or ()})
    union = tool_call_score(called, task.expected_tools, task.forbidden_tools)
    return ToolUseSummary(
        expected=list(task.expected_tools), forbidden=list(task.forbidden_tools), observed_trials=len(observed),
        called=called, missing=[p for p in task.expected_tools if not any(tool_matches(c, p) for c in called)],
        unexpected=[c for c in called if task.expected_tools and not any(tool_matches(c, p) for p in task.expected_tools)],
        forbidden_called=list(union.forbidden_used),
        precision=rnd(mean([o.tool_call_precision for o in observed])),
        recall=rnd(mean([o.tool_call_recall for o in observed])),
        accuracy=rnd(mean([o.tool_call_accuracy for o in observed])),
        forbidden_calls=sum(o.forbidden_tool_calls or 0 for o in observed))
