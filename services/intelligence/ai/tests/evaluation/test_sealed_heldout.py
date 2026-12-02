"""Sealed held-out evaluator (train / held-out split, contamination + simulation guards, env wiring), Loop C end to end
on the sealed split, and the DSPy trainset built from the train split only."""
from __future__ import annotations

from collections.abc import Sequence
from typing import Any

import pytest

from msn_ai.core.settings import Settings
from msn_ai.evaluation import FULL, TASKS, CandidateKind, CandidateState, LoopC, LoopCRefused
from msn_ai.evaluation.admin import UnconfiguredHeldoutEvaluator, build_loop_c
from msn_ai.evaluation.heldout import (
    CatalogSplit,
    SealedHeldoutEvaluator,
    harness_runner_for,
    heldout_evaluator_from_env,
    simulated_runner_for,
    split_catalog,
)
from msn_ai.evaluation.loop_c import CandidateChange, InMemoryLoopCStore
from msn_ai.evaluation.models import BenchmarkTask
from msn_ai.evaluation.runner import TaskRunner

SALT = "unit-test-salt-0123456789"
#: weaker active version (no memory injection, no clarification); the candidate turns both on (simulated effect)
ACTIVE = FULL.model_copy(update={"memory_mode": "off", "clarification": False})
BETTER = {"simulated_config_overrides": {"memory_mode": "inject", "clarification": True}}
TARGET = "product.clarify"


def _heldout_ids(split: CatalogSplit) -> set[str]:
    return {t.id for t in split.provider().heldout_tasks()}


def _candidate(payload: dict[str, Any], kind: CandidateKind = CandidateKind.PROMPT) -> CandidateChange:
    return CandidateChange(candidate_id="cand_x", tenant_id="t1", kind=kind, target=TARGET,
                           base_version=0, payload=payload, proposed_by="agent:learner", created_at="", updated_at="")


# ------------------------------------------------------------------------------------------------ split
def test_split_is_deterministic_stratified_disjoint_and_salted() -> None:
    a, b = split_catalog(SALT), split_catalog(SALT)
    held = _heldout_ids(a)
    assert held == _heldout_ids(b) and a.fingerprint == b.fingerprint
    assert a.heldout_size == 10 and len(a.train) == 20 and held.isdisjoint(a.train_ids)
    assert held | set(a.train_ids) == {t.id for t in TASKS}
    cats = [t.category for t in TASKS if t.id in held]
    assert len(set(cats)) == 10  # one per category (3 tasks each, fraction 1/3)
    other = split_catalog("another-secret-salt-xyz")
    assert _heldout_ids(other) != held and other.fingerprint != a.fingerprint
    assert not any(i in repr(a) for i in held)  # never printed
    assert a.leaked(list(held)[:2] + ["BT-999"]) == 2 and a.leaked(a.train_ids) == 0
    with pytest.raises(ValueError, match="salt"):
        split_catalog("short")
    with pytest.raises(ValueError, match="fraction"):
        split_catalog(SALT, heldout_fraction=1.0)


# ------------------------------------------------------------------------------------------------ evaluator guards
def test_sealed_evaluator_returns_heldout_reports_with_uplift() -> None:
    split = split_catalog(SALT)
    ev = SealedHeldoutEvaluator(split, ACTIVE, simulated_runner_for, trials=3, allow_simulated=True)
    base, cand = ev.evaluate(_candidate(BETTER))
    assert base.metadata.heldout and cand.metadata.heldout
    assert {p.id for p in base.per_task} == _heldout_ids(split)  # ran on the held-out split only
    assert ev.uplift(base, cand) == pytest.approx(0.1)
    same_base, same = ev.evaluate(_candidate({"prompt": "v2"}))  # no effect in the simulation ⇒ no uplift
    assert ev.uplift(same_base, same) == 0.0


def test_contaminated_candidate_and_simulated_runs_are_refused() -> None:
    split = split_catalog(SALT)
    leaked_id = min(_heldout_ids(split))
    ev = SealedHeldoutEvaluator(split, ACTIVE, simulated_runner_for, allow_simulated=True)
    with pytest.raises(LoopCRefused, match="held-out task") as e:
        ev.evaluate(_candidate({"few_shot": [f"solve {leaked_id} like this"]}))
    assert leaked_id not in str(e.value)
    ev.evaluate(_candidate({"few_shot": [f"see {split.train_ids[0]}"]}))  # train ids are fine
    strict = SealedHeldoutEvaluator(split, ACTIVE, simulated_runner_for)
    with pytest.raises(LoopCRefused, match="simulated"):
        strict.evaluate(_candidate(BETTER))


def test_harness_runner_refuses_candidates_before_any_baseline_run() -> None:
    calls: list[CandidateChange | None] = []
    inner = harness_runner_for("127.0.0.1:1")

    def runner_for(c: CandidateChange | None) -> TaskRunner:
        calls.append(c)
        return inner(c)

    ev = SealedHeldoutEvaluator(split_catalog(SALT), FULL, runner_for)
    with pytest.raises(LoopCRefused, match="candidate overlay"):  # no harness overlay for harness_config
        ev.evaluate(_candidate({"prompt": "v2"}, CandidateKind.HARNESS_CONFIG))
    assert calls[0] is None and calls[1] is not None  # resolved both, ran nothing


def test_unpinned_heldout_snapshots_refuse_without_echoing_ids() -> None:
    class RealButUnpinned:
        def __init__(self) -> None:
            self.base = simulated_runner_for(None)

        def info(self) -> Any:
            from dataclasses import replace
            return replace(self.base.info(), simulated=False)

        def preflight(self, task: BenchmarkTask) -> list[str]:
            return [f"{task.id}: repo snapshot is not pinned"]

        def run_trial(self, spec: Any) -> Any:
            raise AssertionError("must not run")

    split = split_catalog(SALT)
    ev = SealedHeldoutEvaluator(split, FULL, lambda c: RealButUnpinned())
    with pytest.raises(LoopCRefused, match="refused 10 task") as e:
        ev.evaluate(_candidate({"prompt": "v2"}))
    assert not any(i in str(e.value) for i in _heldout_ids(split))


# ------------------------------------------------------------------------------------------------ env wiring
@pytest.mark.parametrize(("env", "match"), [
    ({}, "no sealed held-out evaluator"),
    ({"MSN_LOOP_C_HELDOUT": "off"}, "no sealed held-out evaluator"),
    ({"MSN_LOOP_C_HELDOUT": "sealed"}, "salt"),
    ({"MSN_LOOP_C_HELDOUT": "sealed", "MSN_LOOP_C_HELDOUT_SALT": SALT, "MSN_LOOP_C_HELDOUT_TRIALS": "1"}, "TRIALS"),
    ({"MSN_LOOP_C_HELDOUT": "sealed", "MSN_LOOP_C_HELDOUT_SALT": SALT, "MSN_LOOP_C_HELDOUT_RUNNER": "x"}, "RUNNER"),
    ({"MSN_LOOP_C_HELDOUT": "permissive"}, "not sealed"),
])
def test_env_fails_closed(env: dict[str, str], match: str) -> None:
    ev = heldout_evaluator_from_env(Settings(), env)
    assert isinstance(ev, UnconfiguredHeldoutEvaluator)
    with pytest.raises(LoopCRefused, match=match):
        ev.evaluate(_candidate({}))


def test_env_sealed_selection() -> None:
    sealed = {"MSN_LOOP_C_HELDOUT": "sealed", "MSN_LOOP_C_HELDOUT_SALT": SALT}
    ev = heldout_evaluator_from_env(Settings(), sealed)
    assert isinstance(ev, SealedHeldoutEvaluator) and not ev.allow_simulated and ev.config.id == "full"
    with pytest.raises(LoopCRefused, match="candidate overlay"):  # production runner: harness, prompt/skill only
        ev.evaluate(_candidate({"weights": {}}, CandidateKind.ROUTER_WEIGHTS))
    sim = heldout_evaluator_from_env(Settings(), {**sealed, "MSN_LOOP_C_HELDOUT_RUNNER": "simulated"})
    with pytest.raises(LoopCRefused, match="simulated"):
        sim.evaluate(_candidate(BETTER))
    rehearsal = heldout_evaluator_from_env(Settings(), {**sealed, "MSN_LOOP_C_HELDOUT_RUNNER": "simulated",
                                                        "MSN_LOOP_C_HELDOUT_ALLOW_SIMULATED": "1"})
    assert isinstance(rehearsal, SealedHeldoutEvaluator) and rehearsal.allow_simulated


def test_build_loop_c_uses_the_env_evaluator(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("MSN_LOOP_C_HELDOUT", raising=False)
    assert isinstance(build_loop_c(Settings(), store=InMemoryLoopCStore()).evaluator, UnconfiguredHeldoutEvaluator)
    monkeypatch.setenv("MSN_LOOP_C_HELDOUT", "sealed")
    monkeypatch.setenv("MSN_LOOP_C_HELDOUT_SALT", SALT)
    assert isinstance(build_loop_c(Settings(), store=InMemoryLoopCStore()).evaluator, SealedHeldoutEvaluator)


# ------------------------------------------------------------------------------------------------ Loop C end to end
def _loop(evaluator: Any) -> LoopC:
    return LoopC(InMemoryLoopCStore(), evaluator, owners={TARGET: {"owner@acme"}}, min_shadow_runs=1)


def _shadowed(lc: LoopC, payload: dict[str, Any]) -> CandidateChange:
    c = lc.propose("t1", CandidateKind.PROMPT, TARGET, payload, "agent:learner",
                   touched_paths=["prompts/product/clarify.md"], source_tenants=["t1"])
    lc.start_shadow("t1", c.candidate_id, "system")
    return lc.record_shadow("t1", c.candidate_id, runs=3)


def test_loop_c_sealed_heldout_end_to_end_adopt_and_rollback() -> None:
    lc = _loop(SealedHeldoutEvaluator(split_catalog(SALT), ACTIVE, simulated_runner_for, allow_simulated=True))
    c = _shadowed(lc, {"prompt": "clarify-v2", **BETTER})
    ev = lc.evaluate("t1", c.candidate_id)
    assert ev.state is CandidateState.EVALUATED and ev.evaluation is not None and ev.evaluation.passed
    assert ev.evaluation.uplift == pytest.approx(0.1) and ev.evaluation.gate_exit_code == 0
    lc.approve("t1", c.candidate_id, "owner@acme", True, "held-out uplift")
    a = lc.adopt("t1", c.candidate_id, "release-bot")
    assert a.version == 1 and lc.active_payload("t1", TARGET) == {"prompt": "clarify-v2", **BETTER}
    assert lc.rollback("t1", TARGET, "oncall") == 0 and lc.active_payload("t1", TARGET) is None
    assert [e["event"] for e in lc.store.audit_log("t1", c.candidate_id)] == [
        "proposed", "shadow_started", "shadow_recorded", "evaluated", "approved", "adopted", "rolled_back"]
    # no uplift on the held-out split ⇒ rejected, never adoptable
    flat = _shadowed(lc, {"prompt": "clarify-v3"})
    rejected = lc.evaluate("t1", flat.candidate_id)
    assert rejected.state is CandidateState.REJECTED and rejected.evaluation is not None
    assert not rejected.evaluation.passed and rejected.evaluation.uplift == 0.0
    with pytest.raises(LoopCRefused):
        lc.adopt("t1", flat.candidate_id, "release-bot")


def test_loop_c_with_heldout_off_still_refuses(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MSN_LOOP_C_HELDOUT", "off")
    lc = build_loop_c(Settings(), store=InMemoryLoopCStore(), owners={TARGET: {"owner@acme"}})
    c = _shadowed(lc, {"prompt": "clarify-v2", **BETTER})
    with pytest.raises(LoopCRefused, match="no sealed held-out evaluator"):
        lc.evaluate("t1", c.candidate_id)
    stuck = lc.store.get("t1", c.candidate_id)
    assert stuck is not None and stuck.state is CandidateState.SHADOW and stuck.evaluation is None
    with pytest.raises(LoopCRefused):
        lc.approve("t1", c.candidate_id, "owner@acme", True)
    with pytest.raises(LoopCRefused):
        lc.adopt("t1", c.candidate_id, "release-bot")


# ------------------------------------------------------------------------------------------------ DSPy trainset
def test_dspy_trainset_uses_the_train_split_only() -> None:
    import dspy
    from dspy.utils.dummies import DummyLM

    from msn_ai.evaluation.dspy_opt import DspyOptimizationHook, bench_trainset, clarification_example

    split = split_catalog(SALT)
    held = _heldout_ids(split)
    train = bench_trainset(split)
    ids = [x.task_id for x in train]
    assert ids and set(ids) <= set(split.train_ids) and held.isdisjoint(ids)
    assert all(next(t for t in TASKS if t.id == i).category == "ambiguous_requirement" for i in ids)

    class Clarify(dspy.Signature):
        """Ask the single most useful clarification question."""

        request: str = dspy.InputField()
        question: str = dspy.OutputField()

    lc = _loop(SealedHeldoutEvaluator(split, ACTIVE, simulated_runner_for, allow_simulated=True))
    hook = DspyOptimizationHook(lc, "t1", TARGET, lambda: dspy.Predict(Clarify),
                                metric=lambda ex, pred, trace=None: bool(pred.question),
                                lm=DummyLM([{"question": "Which metric matters?"}] * 40), split=split)
    cand = hook.propose_from_bench("agent:optimizer", source_tenants=["t1"])
    assert cand.payload["trainset_task_ids"] == sorted(ids) and cand.payload["trainset_size"] == len(ids)
    assert held.isdisjoint(cand.payload["trainset_task_ids"])
    leaked_task = next(t for t in TASKS if t.id in held and t.clarification is not None)
    leaky: Sequence[Any] = [*train, clarification_example(leaked_task)]
    with pytest.raises(LoopCRefused, match="held-out"):
        hook.propose(leaky, "agent:optimizer", source_tenants=["t1"])
    # the DSPy candidate goes through the same sealed held-out evaluation (no simulated effect ⇒ no uplift ⇒ rejected)
    lc.start_shadow("t1", cand.candidate_id, "system")
    lc.record_shadow("t1", cand.candidate_id, runs=1)
    assert lc.evaluate("t1", cand.candidate_id).state is CandidateState.REJECTED


def test_harness_runner_sends_prompt_candidates_as_overlay() -> None:
    from msn.harness.v1 import harness_pb2

    from msn_ai.evaluation.harness_runner import HarnessTaskRunner
    from msn_ai.evaluation.heldout import candidate_overlay
    from msn_ai.evaluation.runner import TrialSpec

    ov = candidate_overlay(_candidate({"prompt": "v2", "n": 1}, CandidateKind.SKILL))
    assert ov.candidate_id == "cand_x" and ov.kind == "skill" and ov.payload["prompt"] == "v2"
    sent: list[Any] = []

    class Stub:
        def StartTask(self, req: Any) -> Any:  # noqa: N802 - gRPC method name
            sent.append(req)
            raise RuntimeError("stop")

    r = HarnessTaskRunner(Stub(), overlay=ov)
    assert "candidate_overlay" in r.info().enforced
    t = TASKS[0]
    with pytest.raises(RuntimeError):
        r.run_trial(TrialSpec(t, "h", FULL, FULL.config_hash(), 0, 1, "run"))
    assert sent[0].candidate_overlay == ov and isinstance(sent[0], harness_pb2.StartTaskRequest)
    plain: list[Any] = []

    class Stub2(Stub):
        def StartTask(self, req: Any) -> Any:  # noqa: N802
            plain.append(req)
            raise RuntimeError("stop")

    with pytest.raises(RuntimeError):
        HarnessTaskRunner(Stub2()).run_trial(TrialSpec(t, "h", FULL, FULL.config_hash(), 0, 1, "run"))
    assert not plain[0].HasField("candidate_overlay")
