"""Held-out evaluation for Loop C (docs/03 §15.3, docs/11 §14.3).

`BenchmarkHeldoutEvaluator` runs the SEALED held-out tasks for the active version (baseline) and for the candidate with
paired seeds. The held-out tasks come from a `HeldoutProvider` owned by the evaluation service.

`SealedHeldoutEvaluator` is the production evaluator built on it:

* `split_catalog` deterministically splits the bench catalog into a TRAIN split (the only tasks optimisers / candidate
  authors may see: DSPy trainsets, prompt tuning) and a sealed HELD-OUT split. The split is stratified per category and
  keyed by an HMAC with a secret salt (`MSN_LOOP_C_HELDOUT_SALT`), so the held-out membership cannot be derived from the
  public catalog; the held-out ids are never printed (`repr`), never put in refusal messages and never returned to callers
  other than the provider handed to the evaluator.
* candidates whose payload references a held-out task id are refused (contamination);
* both runners are resolved BEFORE any trial runs (a runner that cannot apply the candidate refuses without spending a
  baseline run);
* simulated reports cannot gate adoption unless explicitly allowed (rehearsal / tests);
* the uplift and the promotion verdict are computed by `LoopC.evaluate` with the existing gate (`promotion_rules`).

`heldout_evaluator_from_env` selects the evaluator for the process (`MSN_LOOP_C_HELDOUT=sealed|off`; default: `sealed`
when the split secret `MSN_LOOP_C_HELDOUT_SALT` is provisioned, else off ⇒ `UnconfiguredHeldoutEvaluator`, i.e. every
evaluation is refused — fail closed; missing sealed prerequisites also refuse).
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from .catalog.configs import CONFIGS, BenchConfig
from .catalog.tasks import TASKS
from .loop_c import CandidateChange, LoopCRefused
from .metrics import TrialOutcome
from .models import BenchmarkTask
from .report import BenchmarkReport
from .runner import HeldoutProvider, RunnerInfo, RunnerRefused, TaskRunner, TrialSpec, run_benchmark

MIN_SALT_LEN = 16
_TASK_ID = re.compile(r"BT-[0-9]{3}")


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


class UnconfiguredHeldoutEvaluator:
    """Fail-closed evaluator: evaluation is REFUSED, so nothing can reach the approved/adopted states without a real
    held-out pass (default when `MSN_LOOP_C_HELDOUT` is off or the sealed evaluator's prerequisites are missing)."""

    def __init__(self, reason: str = "no sealed held-out evaluator is configured for this process") -> None:
        self.reason = reason

    def evaluate(self, candidate: CandidateChange) -> Any:
        raise LoopCRefused(self.reason)


# --------------------------------------------------------------------------------------------------- split
def _rank(salt: str, t: BenchmarkTask) -> str:
    return hmac.new(salt.encode(), f"{t.id}@{t.version}".encode(), hashlib.sha256).hexdigest()


class _SealedProvider:
    def __init__(self, tasks: tuple[BenchmarkTask, ...]) -> None:
        self.__tasks = tasks

    def heldout_tasks(self) -> Sequence[BenchmarkTask]:
        return self.__tasks

    def __repr__(self) -> str:
        return f"<sealed held-out provider: {len(self.__tasks)} tasks>"


@dataclass(frozen=True, repr=False)
class CatalogSplit:
    """Train vs sealed held-out split of the bench catalog. Only `train` is public."""

    train: tuple[BenchmarkTask, ...]
    _heldout: tuple[BenchmarkTask, ...] = field(repr=False)
    fingerprint: str  # HMAC over the held-out membership (audit: which split was used), not reversible

    def __repr__(self) -> str:  # never lists held-out ids
        return f"CatalogSplit(train={len(self.train)}, heldout={len(self._heldout)}, fingerprint={self.fingerprint[:12]})"

    @property
    def train_ids(self) -> tuple[str, ...]:
        return tuple(t.id for t in self.train)

    @property
    def heldout_size(self) -> int:
        return len(self._heldout)

    def provider(self) -> HeldoutProvider:
        """The sealed provider handed to the evaluator (the only way to reach the held-out tasks)."""
        return _SealedProvider(self._heldout)

    def leaked(self, ids: Iterable[str]) -> int:
        """How many of `ids` are held-out task ids (guard for trainsets and candidate payloads; returns a count, not
        the ids, so the guard is not a membership listing)."""
        sealed = {t.id for t in self._heldout}
        return len(sealed.intersection(ids))


def split_catalog(salt: str, tasks: Sequence[BenchmarkTask] = TASKS, heldout_fraction: float = 1 / 3) -> CatalogSplit:
    """Deterministic, stratified split: per category, tasks ordered by HMAC(salt, id@version); the first
    round(n × fraction) (≥ 1 when the category has ≥ 2 tasks) are held out."""
    if len(salt) < MIN_SALT_LEN:
        raise ValueError(f"held-out salt must be a secret of at least {MIN_SALT_LEN} characters")
    if not 0 < heldout_fraction < 1:
        raise ValueError("heldout_fraction must be in (0, 1)")
    by_cat: dict[str, list[BenchmarkTask]] = {}
    for t in tasks:
        by_cat.setdefault(t.category, []).append(t)
    held: set[str] = set()
    for cat in sorted(by_cat):
        ts = sorted(by_cat[cat], key=lambda t: _rank(salt, t))
        k = 0 if len(ts) < 2 else min(len(ts) - 1, max(1, round(len(ts) * heldout_fraction)))
        held.update(t.id for t in ts[:k])
    if not held:
        raise ValueError("held-out split is empty")
    heldout = tuple(t for t in tasks if t.id in held)
    fp = hmac.new(salt.encode(), ",".join(sorted(held)).encode(), hashlib.sha256).hexdigest()
    return CatalogSplit(train=tuple(t for t in tasks if t.id not in held), _heldout=heldout, fingerprint=fp)


def referenced_task_ids(payload: Mapping[str, Any]) -> set[str]:
    return set(_TASK_ID.findall(json.dumps(payload, sort_keys=True, default=str)))


# --------------------------------------------------------------------------------------------------- candidate runners
@dataclass
class SimulatedCandidateRunner:
    """Simulated runner with the candidate applied (rehearsal / tests only). A candidate acts on the simulation through
    `payload["simulated_config_overrides"]` (BenchConfig fields, e.g. `{"memory_mode": "inject"}`); without it the
    candidate behaves exactly like the baseline (no uplift)."""

    base: TaskRunner
    overrides: Mapping[str, Any] = field(default_factory=dict)

    def info(self) -> RunnerInfo:
        return self.base.info()

    def preflight(self, task: BenchmarkTask) -> list[str]:
        return self.base.preflight(task)

    def run_trial(self, spec: TrialSpec) -> TrialOutcome:
        if self.overrides:
            cfg = BenchConfig.model_validate({**spec.config.model_dump(), **self.overrides})
            spec = TrialSpec(spec.task, spec.task_hash, cfg, spec.config_hash, spec.trial_index, spec.seed, spec.run_id)
        return self.base.run_trial(spec)


def simulated_runner_for(candidate: CandidateChange | None) -> TaskRunner:
    from .simulated import SimulatedRunner

    if candidate is None:
        return SimulatedRunner()
    ov = candidate.payload.get("simulated_config_overrides") or {}
    if not isinstance(ov, dict):
        raise LoopCRefused("simulated_config_overrides must be an object")
    try:
        BenchConfig.model_validate({**CONFIGS["full"].model_dump(), **ov})
    except ValueError as exc:
        raise LoopCRefused(f"invalid simulated_config_overrides: {exc}") from None
    return SimulatedCandidateRunner(SimulatedRunner(), ov)


#: candidate kinds the harness applies through StartTaskRequest.candidate_overlay (others → BAD_INPUT there)
HARNESS_OVERLAY_KINDS = frozenset({"prompt", "skill"})


def candidate_overlay(candidate: CandidateChange) -> Any:
    """CandidateChange → harness_pb2.CandidateOverlay{candidate_id, kind, payload, target}. The harness reads the text
    from payload system_append | content | text | append_markdown | prompt and names a skill by payload.name |
    skill_id | the target's skill id (learning/loop_bridge.py skill candidates carry skill_id + append_markdown)."""
    from google.protobuf import json_format, struct_pb2
    from msn.harness.v1 import harness_pb2

    payload = struct_pb2.Struct()
    json_format.ParseDict(json.loads(json.dumps(candidate.payload, default=str)), payload)
    return harness_pb2.CandidateOverlay(candidate_id=candidate.candidate_id, kind=str(candidate.kind), payload=payload,
                                        target=candidate.target)


def harness_runner_for(addr: str) -> Callable[[CandidateChange | None], TaskRunner]:
    """Real runs through the harness. The active version runs as-is; a `prompt` / `skill` candidate is sent as
    `StartTaskRequest.candidate_overlay` (applied by the harness to that task only). Other kinds have no harness
    overlay and are refused BEFORE any (paid) baseline run."""

    def runner_for(candidate: CandidateChange | None) -> TaskRunner:
        from .harness_runner import HarnessTaskRunner

        if candidate is None:
            return HarnessTaskRunner.connect(addr)
        if str(candidate.kind) not in HARNESS_OVERLAY_KINDS:
            raise LoopCRefused(f"the harness cannot run a {candidate.kind} candidate: candidate overlay supports only "
                               f"{'/'.join(sorted(HARNESS_OVERLAY_KINDS))}; held-out evaluation refused")
        return HarnessTaskRunner.connect(addr, overlay=candidate_overlay(candidate))

    return runner_for


# --------------------------------------------------------------------------------------------------- sealed evaluator
@dataclass
class SealedHeldoutEvaluator:
    split: CatalogSplit
    config: BenchConfig
    runner_for: Callable[[CandidateChange | None], TaskRunner]
    trials: int = 3
    allow_simulated: bool = False

    def evaluate(self, candidate: CandidateChange) -> tuple[BenchmarkReport, BenchmarkReport]:
        n = self.split.leaked(referenced_task_ids(candidate.payload))
        if n:
            raise LoopCRefused(f"candidate payload references {n} sealed held-out task(s) (contaminated candidate)")
        base_runner, cand_runner = self.runner_for(None), self.runner_for(candidate)  # resolve both before any run
        if not self.allow_simulated and (base_runner.info().simulated or cand_runner.info().simulated):
            raise LoopCRefused("simulated held-out runs cannot gate adoption (set MSN_LOOP_C_HELDOUT_ALLOW_SIMULATED "
                               "only for rehearsal)")
        inner = BenchmarkHeldoutEvaluator(self.split.provider(), self.config,
                                          lambda c: base_runner if c is None else cand_runner, self.trials)
        try:
            base, cand = inner.evaluate(candidate)
        except RunnerRefused as exc:  # e.g. unpinned fixture snapshots; do not echo held-out task ids
            raise LoopCRefused(f"held-out runner refused {str(exc).count(';') + 1} task(s) (e.g. unpinned fixture "
                               "snapshots)") from None
        if not self.allow_simulated and (base.metadata.simulated or cand.metadata.simulated):
            raise LoopCRefused("simulated held-out runs cannot gate adoption")
        return base, cand

    @staticmethod
    def uplift(base: BenchmarkReport, cand: BenchmarkReport) -> float | None:
        vb, vc = base.kpis.verified_success_rate, cand.kpis.verified_success_rate
        return None if vb is None or vc is None else round(vc - vb, 4)


def _truthy(v: str | None) -> bool:
    return (v or "").strip().lower() in ("1", "true", "yes", "on")


def heldout_evaluator_from_env(settings: Any = None, env: Mapping[str, str] | None = None) -> Any:
    """Process evaluator from env (see the service README). Missing prerequisites ⇒ `UnconfiguredHeldoutEvaluator`
    with the reason (fail closed), never a permissive evaluator."""
    e = os.environ if env is None else env
    # default: the sealed held-out split whenever the bench split secret is provisioned; otherwise off (fail closed)
    mode = (e.get("MSN_LOOP_C_HELDOUT") or ("sealed" if e.get("MSN_LOOP_C_HELDOUT_SALT") else "off")).strip().lower()
    if mode in ("", "off"):
        return UnconfiguredHeldoutEvaluator("no sealed held-out evaluator is configured for this process (provision "
                                            "MSN_LOOP_C_HELDOUT_SALT to enable the sealed held-out split)")
    if mode != "sealed":
        return UnconfiguredHeldoutEvaluator(f"MSN_LOOP_C_HELDOUT={mode!r} is not sealed|off; held-out evaluation refused")
    salt = e.get("MSN_LOOP_C_HELDOUT_SALT") or ""
    try:
        split = split_catalog(salt, heldout_fraction=float(e.get("MSN_LOOP_C_HELDOUT_FRACTION") or 1 / 3))
    except ValueError as exc:
        return UnconfiguredHeldoutEvaluator(f"sealed held-out evaluator not configured: {exc}")
    cfg = CONFIGS.get((e.get("MSN_LOOP_C_HELDOUT_CONFIG") or "full").strip())
    if cfg is None:
        return UnconfiguredHeldoutEvaluator("MSN_LOOP_C_HELDOUT_CONFIG must be baseline|harness-enhanced|full")
    trials = int(e.get("MSN_LOOP_C_HELDOUT_TRIALS") or 3)
    if trials < 3:
        return UnconfiguredHeldoutEvaluator("MSN_LOOP_C_HELDOUT_TRIALS must be ≥ 3 (pass^3 is a promotion rule)")
    runner = (e.get("MSN_LOOP_C_HELDOUT_RUNNER") or "harness").strip().lower()
    if runner == "simulated":
        runner_for: Callable[[CandidateChange | None], TaskRunner] = simulated_runner_for
    elif runner == "harness":
        if settings is None:
            from ..core.settings import get_settings
            settings = get_settings()
        runner_for = harness_runner_for(settings.harness_addr)
    else:
        return UnconfiguredHeldoutEvaluator("MSN_LOOP_C_HELDOUT_RUNNER must be harness|simulated")
    return SealedHeldoutEvaluator(split, cfg, runner_for, trials,
                                  allow_simulated=_truthy(e.get("MSN_LOOP_C_HELDOUT_ALLOW_SIMULATED")))


__all__ = ["BenchmarkHeldoutEvaluator", "CatalogSplit", "SealedHeldoutEvaluator", "SimulatedCandidateRunner",
           "UnconfiguredHeldoutEvaluator", "harness_runner_for", "heldout_evaluator_from_env", "referenced_task_ids",
           "simulated_runner_for", "split_catalog"]
