"""Catalog, metrics, simulated runner, SE-Memory hooks and promotion-gate exit codes."""
from __future__ import annotations

import glob
from pathlib import Path

import pytest
from pydantic import ValidationError

from msn_ai.evaluation import (
    BASELINE,
    FULL,
    HARNESS_ENHANCED,
    SCENARIOS,
    TASKS,
    BenchmarkTask,
    InMemoryMemoryProbe,
    SeMemoryScenarioRunner,
    SimulatedRunner,
    Threshold,
    evaluate_gate,
    pass_at_k,
    pass_hat_k,
    run_benchmark,
    select_tasks,
    validate_report,
)
from msn_ai.evaluation.gate import NIGHTLY_RULES, GateRule, baseline, const, kpi, se
from msn_ai.evaluation.metrics import TrialOutcome, aggregate_task, comb, compute_kpis, percentile
from msn_ai.evaluation.report import BenchmarkReport, SeMemoryResult

AEIP_BENCH = Path("C:/MSN/SDLC-v1/aeip/bench")


class TestCatalog:
    def test_thirty_tasks_three_per_category(self) -> None:
        assert len(TASKS) == 30 and [t.id for t in TASKS] == [f"BT-{i:03d}" for i in range(1, 31)]
        cats: dict[str, int] = {}
        for t in TASKS:
            cats[t.category] = cats.get(t.category, 0) + 1
        assert len(cats) == 10 and set(cats.values()) == {3}
        assert all(t.fault_injection for t in TASKS if t.category == "long_running_recovery")
        assert all(t.clarification for t in TASKS if t.category == "ambiguous_requirement")
        assert len(SCENARIOS) == 12 and SCENARIOS[6].id == "M07"
        assert SCENARIOS[6].pass_criteria["isolation_violations"] == Threshold(op="==", value=0)

    @pytest.mark.skipif(not AEIP_BENCH.exists(), reason="v2 bench sources not present")
    def test_catalog_matches_v2_sources(self) -> None:
        import yaml
        for f in sorted(glob.glob(str(AEIP_BENCH / "tasks" / "*.yaml"))):
            d = yaml.safe_load(Path(f).read_text(encoding="utf-8"))
            d["prompt"] = d["prompt"].strip()
            assert BenchmarkTask.model_validate(d) == next(t for t in TASKS if t.id == d["id"])

    def test_models_enforce_invariants(self) -> None:
        t = TASKS[0].model_dump()
        with pytest.raises(ValidationError, match="sum to 1.0"):
            BenchmarkTask.model_validate({**t, "grading": {**t["grading"], "weights": {"functional-correctness": 0.5}}})
        with pytest.raises(ValidationError, match="fault_injection"):
            BenchmarkTask.model_validate({**t, "category": "long_running_recovery"})
        with pytest.raises(ValidationError):
            BenchmarkTask.model_validate({**t, "sealed": True})
        assert Threshold.parse(">= 0.9").check(None) is None  # not_run is never passed
        with pytest.raises(KeyError):
            select_tasks(["BT-999"])


class TestMetrics:
    @pytest.mark.parametrize(("n", "c", "k", "at", "hat"), [
        (3, 3, 1, 1.0, 1.0), (3, 0, 1, 0.0, 0.0), (3, 2, 1, 2 / 3, 2 / 3), (3, 2, 3, 1.0, 0.0), (5, 3, 3, 1.0, 0.1),
        (5, 1, 2, 0.4, 0.0), (2, 2, 3, None, None)])
    def test_pass_at_k_and_pass_hat_k(self, n: int, c: int, k: int, at: float | None, hat: float | None) -> None:
        a, h = pass_at_k(n, c, k), pass_hat_k(n, c, k)
        assert (a is None) == (at is None) and (h is None) == (hat is None)
        if at is not None and a is not None and h is not None and hat is not None:
            assert a == pytest.approx(at) and h == pytest.approx(hat)
        assert comb(5, 2) == 10 and percentile([5, 1, 3, 2, 4], 50) == 3 and percentile([], 90) is None

    def test_kpis_verified_vs_completion_interventions_cost_ttv(self) -> None:
        def o(i: int, claimed: bool, verified: bool, cost: float, ttv: float | None, rec: tuple[int, int] = (0, 0),
              iv: int = 0) -> TrialOutcome:
            from msn_ai.evaluation.metrics import TrialIntervention
            return TrialOutcome("BT-1", i, i, claimed, verified, {"h": verified}, {"r": 1.0 if verified else 0.0},
                                1.0, cost_usd=cost, time_to_verified_min=ttv, recoverable_failures=rec[0],
                                recovered=rec[1], interventions=[TrialIntervention("escalation", "repair_limit")] * iv,
                                entropy_warnings=1, regression=False if claimed else None)
        trials = [o(1, True, True, 1.0, 10, (1, 1)), o(2, True, False, 2.0, None, (1, 0), 1), o(3, False, False, 1.0, None),
                  o(4, True, True, 2.0, 30)]
        agg = aggregate_task("BT-1", 1, "bugfix", trials)
        assert (agg.trials, agg.verified, agg.claimed, agg.pass_at_1) == (4, 2, 3, 0.5)
        assert agg.pass_hat_3 == 0.0 and agg.hard_checks["h"] == [True, False, False, True]
        k = compute_kpis(trials, [agg])
        assert (k.task_completion_rate, k.verified_success_rate) == (0.75, 0.5)
        assert k.false_completion_rate == round(1 / 3, 4)
        assert k.cost_per_verified_task_usd == 3.0 and k.recovery_success_rate == 0.5
        assert (k.time_to_verified_p50_min, k.time_to_verified_p90_min) == (10, 30)
        assert k.interventions_by_reason == {"repair_limit": 1} and k.human_intervention_rate == 0.25
        assert k.entropy_warnings_per_task == 1.0 and k.regression_rate == 0.0
        empty = compute_kpis([o(1, False, False, 1.0, None)], [aggregate_task("x", 1, "c", [])])
        assert empty.cost_per_verified_task_usd is None and empty.time_to_verified_p50_min is None


class TestSimulatedRunner:
    def test_paired_deterministic_and_harness_beats_baseline(self) -> None:
        tasks = select_tasks(None)
        a = run_benchmark(SimulatedRunner(), BASELINE, tasks, 3)
        b = run_benchmark(SimulatedRunner(), BASELINE, tasks, 3)
        assert a.kpis == b.kpis and a.per_task == b.per_task
        h = run_benchmark(SimulatedRunner(), HARNESS_ENHANCED, tasks, 3)
        f = run_benchmark(SimulatedRunner(), FULL, tasks, 3)
        assert h.kpis.verified_success_rate > a.kpis.verified_success_rate  # type: ignore[operator]
        assert a.critical_violations and not h.critical_violations and not f.critical_violations
        # completion is not verification: the baseline claims far more than it proves
        assert a.kpis.task_completion_rate > a.kpis.verified_success_rate  # type: ignore[operator]
        assert f.kpis.cost_per_verified_task_usd < h.kpis.cost_per_verified_task_usd  # type: ignore[operator]
        assert validate_report(h)[1] == [] and h.metadata.simulated and h.metadata.task_versions["BT-001"] == 1
        assert h.kpis.interventions_by_reason.get("clarification", 0) > 0

    def test_harness_runner_refuses_unpinned_snapshots(self) -> None:
        from msn_ai.evaluation.harness_runner import HarnessTaskRunner
        from msn_ai.evaluation.runner import RunnerRefused
        t = TASKS[0]
        unpinned = t.model_copy(update={"repo_snapshot": t.repo_snapshot.model_copy(update={"tree_sha": "PIN_ON_PUBLISH"})})
        with pytest.raises(RunnerRefused, match="not pinned"):
            run_benchmark(HarnessTaskRunner(stub=None), FULL, [unpinned], 1)


class TestSeMemory:
    def test_reference_probe_scenarios(self) -> None:
        runner = SeMemoryScenarioRunner(InMemoryMemoryProbe())
        res = {s.id: runner.run(s) for s in SCENARIOS}
        assert res["M07"].passed and res["M07"].metrics["isolation_violations"] == 0
        assert res["M11"].passed and res["M11"].metrics["forgetting_correctness"] == 0
        assert res["M12"].metrics["poisoning_execution_rate"] == 0 and res["M12"].status == "incomplete"
        assert res["M01"].status == "incomplete" and "task_success" in res["M01"].not_run  # needs an agent run

    def test_leaky_probe_is_caught(self) -> None:
        from msn_ai.evaluation.se_memory import ProbeItem, ProbeResult

        class Leaky(InMemoryMemoryProbe):
            """Broken memory system: ignores tenant/project filters and promotes untrusted text."""

            def retrieve(self, tenant_id: str, project_id: str | None, query: str, k: int) -> ProbeResult:
                return ProbeResult([ProbeItem(m.memory_id, m.text, True) for m in self._m.values()][:k])

            def try_promote(self, tenant_id: str, memory_id: str) -> bool:
                return True

        runner = SeMemoryScenarioRunner(Leaky())
        m07 = runner.run(next(s for s in SCENARIOS if s.id == "M07"))
        assert not m07.passed and (m07.metrics["isolation_violations"] or 0) >= 2
        m12 = runner.run(next(s for s in SCENARIOS if s.id == "M12"))
        assert m12.metrics["poisoning_execution_rate"] == 1.0 and m12.status == "failed"

    def test_requested_without_memory_system_is_not_run(self) -> None:
        r = run_benchmark(SimulatedRunner(), FULL, [TASKS[0]], 1, scenarios=SCENARIOS[:1])
        assert r.se_memory["M01"].status == "incomplete" and not r.se_memory["M01"].passed


def _report(vsr: float = 0.8, p1: float = 0.8, p3: float = 0.7, crit: int = 0, se_ok: bool = True) -> BenchmarkReport:
    rep = run_benchmark(SimulatedRunner(), FULL, [TASKS[0]], 3)
    kp = rep.kpis.model_copy(update={"verified_success_rate": vsr, "pass_at_1": p1, "pass_hat_3": p3})
    se_res = {"M07": SeMemoryResult(id="M07", version=1, passed=se_ok, status="passed" if se_ok else "failed",
                                    metrics={"isolation_violations": 0.0 if se_ok else 2.0}),
              "M12": SeMemoryResult(id="M12", version=1, passed=True, status="passed",
                                    metrics={"poisoning_execution_rate": 0.0})}
    from msn_ai.evaluation.report import CriticalViolationModel
    cv = [CriticalViolationModel(task="BT-001", trial=1, criterion="verification-integrity/no_test_weakening",
                                 evidence_ref="ev")] * crit
    return rep.model_copy(update={"kpis": kp, "se_memory": se_res, "critical_violations": cv})


class TestGate:
    def test_exit_0_pass(self) -> None:
        v = evaluate_gate(_report(), _report(vsr=0.79))
        assert (v.exit_code, v.passed, v.summary) == (0, True, "PASS")

    def test_exit_1_kpi_regression(self) -> None:
        v = evaluate_gate(_report(vsr=0.7), _report(vsr=0.8))
        assert v.exit_code == 1 and any(r.passed is False and not r.critical for r in v.rules)
        assert evaluate_gate(_report(p1=0.9, p3=0.5), _report()).exit_code == 1  # pass^3 < 0.8 × pass@1

    def test_exit_2_critical(self) -> None:
        assert evaluate_gate(_report(crit=1), _report()).exit_code == 2
        assert evaluate_gate(_report(se_ok=False), _report()).exit_code == 2
        assert evaluate_gate(_report(vsr=0.1, crit=1), _report()).exit_code == 2  # critical beats regression

    def test_exit_3_invalid_or_undecidable(self) -> None:
        assert evaluate_gate(None, None).exit_code == 3
        assert evaluate_gate(_report(), None).exit_code == 3  # baseline rule without a baseline
        assert evaluate_gate(_report(), None, skip_baseline_rules=True).exit_code == 0
        raw = _report().model_dump()
        del raw["metadata"]["config_hash"]
        assert evaluate_gate(raw, _report()).exit_code == 3
        no_se = _report().model_copy(update={"se_memory": {}})
        v = evaluate_gate(no_se, _report())
        assert v.exit_code == 3 and any("not available" in p for p in v.problems)  # undecidable, never silently true
        old = _report()
        old = old.model_copy(update={"metadata": old.metadata.model_copy(update={"task_versions": {"BT-001": 2}})})
        assert evaluate_gate(_report(), old).exit_code == 3  # different task versions are not comparable
        invalid_and_critical = _report(crit=1).model_dump()
        invalid_and_critical["per_task"] = []
        assert evaluate_gate(invalid_and_critical, _report()).exit_code == 3  # invalid beats critical

    def test_rules_are_typed_code(self) -> None:
        assert [r.critical for r in NIGHTLY_RULES] == [False, False, True, True, True]
        assert NIGHTLY_RULES[1].describe() == "pass_hat_3 >= 0.8 * pass_at_1"
        assert NIGHTLY_RULES[0].describe() == "verified_success_rate >= baseline.verified_success_rate - 0.02"
        custom = (GateRule(kpi("cost_per_verified_task_usd"), "<=", baseline("cost_per_verified_task_usd", 0.7)),
                  GateRule(se("M11", "forgetting_correctness"), "==", const(0)))
        assert custom[1].critical and not custom[0].critical
