"""DSPy optimisation hook, gated by Loop C.

Compiles a DSPy program (e.g. a product-intelligence clarifier) with `dspy.BootstrapFewShot` or `dspy.MIPROv2` against
the Model Gateway (`core.llm.dspy_lm`), serialises the optimised state and PROPOSES it to Loop C as a `dspy_program`
candidate. Nothing is ever adopted here: production code loads the program through `load_active`, which only applies
state from a Loop C adoption (shadow → held-out → owner approval → adopt; rollback restores the previous state).

Trainset: `bench_trainset(split)` builds examples from the TRAIN split of the bench catalog only (`heldout.split_catalog`,
the same split the sealed held-out evaluator uses), so an optimiser never sees a held-out task. Every example carries its
`task_id`; when the hook knows the split, `propose` refuses a trainset that contains any held-out task (leak guard).
"""
from __future__ import annotations

import hashlib
import json
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from ..core.llm import dspy_lm
from .heldout import CatalogSplit
from .loop_c import CandidateChange, CandidateKind, LoopC, LoopCRefused
from .models import BenchmarkTask

Optimizer = Literal["bootstrap", "mipro"] | Callable[[Any, Sequence[Any]], Any]
ExampleFn = Callable[[BenchmarkTask], Any]


def clarification_example(task: BenchmarkTask) -> Any:
    """`product.clarify` example: the task prompt (request) → the first question a good clarifier asks (tasks with a
    clarification section only)."""
    import dspy

    if task.clarification is None:
        return None
    return dspy.Example(task_id=task.id, request=task.prompt,
                        question=task.clarification.expected_questions[0]).with_inputs("request")


def bench_trainset(split: CatalogSplit, to_example: ExampleFn = clarification_example) -> list[Any]:
    """Examples from the TRAIN split only (held-out tasks are not reachable from here)."""
    return [ex for t in split.train if (ex := to_example(t)) is not None]


def _task_ids(trainset: Sequence[Any]) -> list[str]:
    out = []
    for x in trainset:
        tid = x.get("task_id") if hasattr(x, "get") else getattr(x, "task_id", None)
        if tid:
            out.append(str(tid))
    return out


@dataclass
class DspyOptimizationHook:
    loop_c: LoopC
    tenant_id: str
    target: str  # e.g. "product.clarify"
    program_factory: Callable[[], Any]  # → dspy.Module
    metric: Callable[..., Any]
    optimizer: Optimizer = "bootstrap"
    lm: Any | None = None  # dspy.LM; default: the Model Gateway via core.llm.dspy_lm()
    max_demos: int = 4
    split: CatalogSplit | None = None  # when set, trainsets containing held-out tasks are refused

    def _optimize(self, program: Any, trainset: Sequence[Any]) -> Any:
        import dspy

        if callable(self.optimizer):
            return self.optimizer(program, trainset)
        if self.optimizer == "mipro":
            tp = dspy.MIPROv2(metric=self.metric, auto="light")
            return tp.compile(program, trainset=list(trainset), max_bootstrapped_demos=self.max_demos,
                              max_labeled_demos=self.max_demos)
        tp = dspy.BootstrapFewShot(metric=self.metric, max_bootstrapped_demos=self.max_demos,
                                   max_labeled_demos=self.max_demos)
        return tp.compile(program, trainset=list(trainset))

    def propose(self, trainset: Sequence[Any], proposed_by: str, source_tenants: Sequence[str]) -> CandidateChange:
        """Optimise and propose. `source_tenants` = tenants whose runs produced the trainset (must be this tenant only:
        Loop C refuses learning from multi-tenant runs)."""
        import dspy

        ids = _task_ids(trainset)
        if self.split is not None and self.split.leaked(ids):
            raise LoopCRefused("trainset contains sealed held-out task(s): optimisers may only use the train split")

        program = self.program_factory()
        with dspy.context(lm=self.lm if self.lm is not None else dspy_lm()):
            compiled = self._optimize(program, trainset)
        state = compiled.dump_state()
        train_hash = hashlib.sha256(json.dumps([dict(x) for x in trainset], sort_keys=True,
                                               default=str).encode()).hexdigest()
        name = self.optimizer if isinstance(self.optimizer, str) else getattr(self.optimizer, "__name__", "custom")
        payload = {"program": self.target, "optimizer": name, "state": state, "trainset_size": len(trainset),
                   "trainset_hash": train_hash, "trainset_task_ids": sorted(set(ids))}
        return self.loop_c.propose(self.tenant_id, CandidateKind.DSPY_PROGRAM, self.target, payload, proposed_by,
                                   touched_paths=[f"dspy/{self.target}"], source_tenants=source_tenants)

    def propose_from_bench(self, proposed_by: str, source_tenants: Sequence[str],
                           to_example: ExampleFn = clarification_example) -> CandidateChange:
        """Optimise on `bench_trainset(self.split)` (train split only) and propose."""
        if self.split is None:
            raise LoopCRefused("no catalog split configured: cannot build a bench trainset safely")
        trainset = bench_trainset(self.split, to_example)
        if not trainset:
            raise LoopCRefused("the train split yields no examples for this program")
        return self.propose(trainset, proposed_by, source_tenants)

    def load_active(self) -> Any:
        """The program with the state of the ACTIVE Loop C adoption (baseline program when nothing is adopted)."""
        program = self.program_factory()
        payload = self.loop_c.active_payload(self.tenant_id, self.target)
        if payload and payload.get("state"):
            program.load_state(payload["state"])
        return program
