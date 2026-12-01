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
from .metrics import TrialOutcome, aggregate_task, compute_kpis, per_category, rnd
from .models import BenchmarkTask, SeMemoryScenario
from .report import BenchmarkReport, CriticalViolationModel, RunMetadata, SeMemoryResult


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
                  clock: Callable[[], datetime] = lambda: datetime.now(UTC)) -> BenchmarkReport:
    if trials < 1:
        raise ValueError("trials must be a positive integer")
    if not tasks:
        raise ValueError("no tasks selected")
    refusals = [r for t in tasks for r in runner.preflight(t)]
    if refusals:
        raise RunnerRefused("; ".join(refusals))
    started = clock()
    run_id = f"run_{uuid.uuid4().hex[:20]}"
    chash = config.config_hash()
    outcomes: list[TrialOutcome] = []
    per: dict[str, list[TrialOutcome]] = {}
    for t in tasks:
        th = task_hash(t)
        for i in range(1, trials + 1):
            o = runner.run_trial(TrialSpec(t, th, config, chash, i, seed_from(t.id, t.version, i), run_id))
            per.setdefault(t.id, []).append(o)
            outcomes.append(o)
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
    finished = clock()
    prompt_hash = hashlib.sha256("\n---\n".join(f"{t.id}@{t.version}\n{t.prompt}" for t in tasks).encode()).hexdigest()
    md = RunMetadata(
        run_id=run_id, started_at=started.isoformat(), finished_at=finished.isoformat(), config=config.id,
        config_hash=chash, model=info.model, adapter=info.adapter, adapter_version=info.adapter_version,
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
    )
