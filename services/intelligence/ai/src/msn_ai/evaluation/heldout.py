"""Held-out evaluator for Loop C: runs the SEALED held-out tasks for the active version (baseline) and for the candidate
with paired seeds. The held-out tasks come from a `HeldoutProvider` owned by the evaluation service (never stored in the
repository, never reachable by the candidate)."""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from .catalog.configs import BenchConfig
from .loop_c import CandidateChange
from .report import BenchmarkReport
from .runner import HeldoutProvider, TaskRunner, run_benchmark


@dataclass
class BenchmarkHeldoutEvaluator:
    provider: HeldoutProvider
    config: BenchConfig
    #: runner for the active version (candidate=None) or with the candidate change applied
    runner_for: Callable[[CandidateChange | None], TaskRunner]
    trials: int = 3

    def evaluate(self, candidate: CandidateChange) -> tuple[BenchmarkReport, BenchmarkReport]:
        tasks = list(self.provider.heldout_tasks())
        if not tasks:
            raise ValueError("held-out set is empty")
        base = run_benchmark(self.runner_for(None), self.config, tasks, self.trials, heldout=True,
                             revision=f"{candidate.target}@v{candidate.base_version}")
        cand = run_benchmark(self.runner_for(candidate), self.config, tasks, self.trials, heldout=True,
                             revision=f"{candidate.target}@candidate:{candidate.candidate_id}")
        return base, cand
