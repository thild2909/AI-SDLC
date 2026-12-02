"""Loop C invariants, DSPy hook gated by Loop C, Postgres stores (RLS), gRPC round trips."""
from __future__ import annotations

import uuid
from collections.abc import Iterator, Sequence
from concurrent import futures
from dataclasses import dataclass, replace
from typing import Any

import grpc
import pytest
from google.protobuf import json_format
from msn.ai.v1 import ai_pb2, ai_pb2_grpc
from msn.harness.v1 import harness_pb2, harness_pb2_grpc

from msn_ai.evaluation import FULL, TASKS, CandidateKind, CandidateState, LoopC, LoopCRefused, SimulatedRunner
from msn_ai.evaluation.grpc_service import EvaluationDeps, register
from msn_ai.evaluation.harness_runner import GradeResult, HarnessTaskRunner
from msn_ai.evaluation.heldout import BenchmarkHeldoutEvaluator
from msn_ai.evaluation.loop_c import CandidateChange, InMemoryLoopCStore, LoopCStore
from msn_ai.evaluation.metrics import TrialOutcome
from msn_ai.evaluation.models import BenchmarkTask, RepoSnapshot
from msn_ai.evaluation.runner import RunnerInfo, TaskRunner, TrialSpec, run_benchmark
from msn_ai.evaluation.store import InMemoryReportStore

HELDOUT = [t.model_copy(update={"id": f"BT-9{i:02d}"}) for i, t in enumerate(TASKS[:4])]  # stand-in sealed set


class Provider:
    def heldout_tasks(self) -> Sequence[BenchmarkTask]:
        return HELDOUT


@dataclass
class Boosted:
    """Runner wrapper: the candidate changes the verified rate (simulates a better/worse prompt)."""

    base: TaskRunner
    flip_to: bool | None = None
    critical: bool = False

    def info(self) -> RunnerInfo:
        return self.base.info()

    def preflight(self, task: BenchmarkTask) -> list[str]:
        return []

    def run_trial(self, spec: TrialSpec) -> TrialOutcome:
        o = self.base.run_trial(spec)
        if self.flip_to is not None:
            o = replace(o, verified=self.flip_to, claimed_complete=True)
        if self.critical:
            from msn_ai.evaluation.metrics import CriticalViolation
            o = replace(o, critical_violations=[CriticalViolation(o.task_id, o.trial_index, "x/no_test_weakening", "ev")])
        return o


def make_loop(store: LoopCStore | None = None, candidate_runner: Boosted | None = None, tenant: str = "t1") -> LoopC:
    cand = candidate_runner or Boosted(SimulatedRunner(), flip_to=True)

    def runner_for(c: CandidateChange | None) -> TaskRunner:
        return Boosted(SimulatedRunner(), flip_to=False) if c is None else cand

    ev = BenchmarkHeldoutEvaluator(Provider(), FULL, runner_for, trials=3)
    return LoopC(store or InMemoryLoopCStore(), ev, owners={"product.clarify": {"owner@acme"}}, min_shadow_runs=2)


def full_cycle(lc: LoopC, tenant: str = "t1", payload: dict[str, Any] | None = None) -> CandidateChange:
    c = lc.propose(tenant, CandidateKind.PROMPT, "product.clarify", payload or {"prompt": "v2"}, "agent:learner",
                   touched_paths=["prompts/product/clarify.md"], source_tenants=[tenant])
    lc.start_shadow(tenant, c.candidate_id, "system")
    lc.record_shadow(tenant, c.candidate_id, runs=2)
    lc.evaluate(tenant, c.candidate_id)
    return lc.approve(tenant, c.candidate_id, "owner@acme", True, "uplift verified on held-out")


class TestLoopC:
    def test_full_cycle_adopt_with_version_and_rollback(self) -> None:
        lc = make_loop()
        c = full_cycle(lc)
        assert c.state is CandidateState.APPROVED and c.evaluation is not None and c.evaluation.uplift == 1.0
        a = lc.adopt("t1", c.candidate_id, "release-bot")
        assert a.version == 1 and lc.active_version("t1", "product.clarify") == 1
        assert lc.active_payload("t1", "product.clarify") == {"prompt": "v2"}
        c2 = full_cycle(lc, payload={"prompt": "v3"})
        assert c2.base_version == 1 and lc.adopt("t1", c2.candidate_id, "release-bot").version == 2
        assert lc.rollback("t1", "product.clarify", "oncall") == 1  # one step
        assert lc.active_payload("t1", "product.clarify") == {"prompt": "v2"}
        events = [e["event"] for e in lc.store.audit_log("t1", c2.candidate_id)]
        assert events == ["proposed", "shadow_started", "shadow_recorded", "evaluated", "approved", "adopted",
                          "rolled_back"]

    @pytest.mark.parametrize("path", ["services/intelligence/ai/src/msn_ai/evaluation/gate.py", "bench/heldout/tasks.json",
                                      "bench/graders/verification-integrity.yaml", "policy/base/default.rego"])
    def test_sealed_evaluator_refused(self, path: str) -> None:
        lc = make_loop()
        with pytest.raises(LoopCRefused, match="sealed"):
            lc.propose("t1", CandidateKind.HARNESS_CONFIG, "harness.repair_loop", {}, "agent", touched_paths=[path],
                       source_tenants=["t1"])
        with pytest.raises(LoopCRefused, match="sealed"):
            lc.propose("t1", CandidateKind.PROMPT, "evaluation.judge", {}, "agent", source_tenants=["t1"])
        assert all(c.state is CandidateState.REJECTED for c in lc.store.list_candidates("t1"))

    def test_no_learning_from_multi_tenant_runs(self) -> None:
        lc = make_loop()
        with pytest.raises(LoopCRefused, match="multi-tenant"):
            lc.propose("t1", CandidateKind.SKILL, "product.clarify", {}, "agent", source_tenants=["t1", "t2"])
        with pytest.raises(LoopCRefused, match="multi-tenant"):
            lc.propose("t1", CandidateKind.SKILL, "product.clarify", {}, "agent", source_tenants=["t2"])

    def test_order_is_enforced(self) -> None:
        lc = make_loop()
        c = lc.propose("t1", CandidateKind.PROMPT, "product.clarify", {}, "agent", source_tenants=["t1"])
        with pytest.raises(LoopCRefused, match="shadow first"):
            lc.evaluate("t1", c.candidate_id)
        with pytest.raises(LoopCRefused, match="adoption requires"):
            lc.adopt("t1", c.candidate_id, "x")
        lc.start_shadow("t1", c.candidate_id, "s")
        lc.record_shadow("t1", c.candidate_id, runs=1)
        with pytest.raises(LoopCRefused, match="not enough shadow"):
            lc.evaluate("t1", c.candidate_id)
        with pytest.raises(LoopCRefused, match="passed the held-out"):
            lc.approve("t1", c.candidate_id, "owner@acme", True)

    def test_no_uplift_or_safety_regression_rejects(self) -> None:
        flat = make_loop(candidate_runner=Boosted(SimulatedRunner(), flip_to=False))
        c = flat.propose("t1", CandidateKind.PROMPT, "product.clarify", {}, "agent", source_tenants=["t1"])
        flat.start_shadow("t1", c.candidate_id, "s")
        flat.record_shadow("t1", c.candidate_id, runs=3)
        r = flat.evaluate("t1", c.candidate_id)
        assert r.state is CandidateState.REJECTED and "verified_success_rate" in (r.rejection_reason or "")
        unsafe = make_loop(candidate_runner=Boosted(SimulatedRunner(), flip_to=True, critical=True))
        c2 = unsafe.propose("t1", CandidateKind.PROMPT, "product.clarify", {}, "agent", source_tenants=["t1"])
        unsafe.start_shadow("t1", c2.candidate_id, "s")
        unsafe.record_shadow("t1", c2.candidate_id, runs=3)
        assert unsafe.evaluate("t1", c2.candidate_id).state is CandidateState.REJECTED
        c3 = unsafe.propose("t1", CandidateKind.PROMPT, "product.clarify", {}, "agent", source_tenants=["t1"])
        unsafe.start_shadow("t1", c3.candidate_id, "s")
        unsafe.record_shadow("t1", c3.candidate_id, runs=3, safety_incidents=1)
        assert "safety incident" in (unsafe.evaluate("t1", c3.candidate_id).rejection_reason or "")

    def test_approval_rules_and_stale_base(self) -> None:
        lc = make_loop()
        c = lc.propose("t1", CandidateKind.PROMPT, "product.clarify", {}, "owner@acme", source_tenants=["t1"])
        lc.start_shadow("t1", c.candidate_id, "s")
        lc.record_shadow("t1", c.candidate_id, runs=2)
        lc.evaluate("t1", c.candidate_id)
        with pytest.raises(LoopCRefused, match="not an owner"):
            lc.approve("t1", c.candidate_id, "mallory", True)
        with pytest.raises(LoopCRefused, match="proposer"):
            lc.approve("t1", c.candidate_id, "owner@acme", True)
        a, b = full_cycle(lc), full_cycle(lc, payload={"prompt": "other"})
        lc.adopt("t1", a.candidate_id, "bot")
        with pytest.raises(LoopCRefused, match="stale"):
            lc.adopt("t1", b.candidate_id, "bot")

    def test_tenant_scoped(self) -> None:
        lc = make_loop()
        c = full_cycle(lc)
        lc.adopt("t1", c.candidate_id, "bot")
        assert lc.active_version("t2", "product.clarify") == 0
        with pytest.raises(KeyError):
            lc.adopt("t2", c.candidate_id, "bot")



class PinnedFixtures:
    """Stands in for FixtureResolver: the test's fake pin is the fixture (no git / bundles needed)."""

    def check(self, task: BenchmarkTask) -> list[str]:
        return []

    def resolve(self, task: BenchmarkTask):  # type: ignore[no-untyped-def]
        from pathlib import Path

        from msn_ai.evaluation.fixtures import ResolvedSnapshot
        rs = task.repo_snapshot
        return ResolvedSnapshot(task.id, rs.fixture, f"bundle://{rs.fixture}", rs.git_ref, rs.tree_sha, rs.tree_sha,
                                Path(f"{rs.fixture}.bundle"))

def test_dspy_optimisation_is_gated_by_loop_c() -> None:
    import dspy
    from dspy.utils.dummies import DummyLM

    from msn_ai.evaluation.dspy_opt import DspyOptimizationHook

    class Clarify(dspy.Signature):
        """Ask the single most useful clarification question."""

        request: str = dspy.InputField()
        question: str = dspy.OutputField()

    lc = make_loop()
    hook = DspyOptimizationHook(lc, "t1", "product.clarify", lambda: dspy.Predict(Clarify),
                                metric=lambda ex, pred, trace=None: bool(pred.question),
                                lm=DummyLM([{"question": "Which endpoint is slow?"}] * 20))
    train = [dspy.Example(request="make it faster", question="Which endpoint?").with_inputs("request"),
             dspy.Example(request="add export", question="Which format?").with_inputs("request")]
    cand = hook.propose(train, "agent:optimizer", source_tenants=["t1"])
    assert cand.kind is CandidateKind.DSPY_PROGRAM and cand.payload["trainset_size"] == 2
    assert cand.payload["state"]["demos"]
    assert len(hook.load_active().demos) == 0  # proposed ≠ adopted
    with pytest.raises(LoopCRefused):
        hook.propose(train, "agent:optimizer", source_tenants=["t1", "t2"])
    lc.start_shadow("t1", cand.candidate_id, "s")
    lc.record_shadow("t1", cand.candidate_id, runs=2)
    lc.evaluate("t1", cand.candidate_id)
    lc.approve("t1", cand.candidate_id, "owner@acme", True)
    lc.adopt("t1", cand.candidate_id, "bot")
    assert len(hook.load_active().demos) == 2
    lc.rollback("t1", "product.clarify", "oncall")
    assert len(hook.load_active().demos) == 0


@pytest.fixture
def pg_pool() -> Iterator[Any]:
    try:
        from psycopg.rows import dict_row
        from psycopg_pool import ConnectionPool
        pool = ConnectionPool("postgresql://msn:msn_dev_password@localhost:15432/msn", min_size=1, max_size=2,
                              kwargs={"row_factory": dict_row}, open=True, timeout=5)
        with pool.connection() as c:
            c.execute("SELECT 1 FROM evaluation.loop_c_candidates LIMIT 1")
    except Exception as exc:  # noqa: BLE001
        pytest.skip(f"postgres/0014 not available: {exc}")
    yield pool
    pool.close()


@pytest.mark.integration
def test_pg_loop_c_and_report_store_with_rls(pg_pool: Any) -> None:
    from msn_ai.core.db import system_tx, tenant_tx
    from msn_ai.evaluation.store import PgLoopCStore, PgReportStore

    t, o = f"t_ev_{uuid.uuid4().hex[:8]}", f"t_ev_{uuid.uuid4().hex[:8]}"
    try:
        lc = make_loop(store=PgLoopCStore(pg_pool), tenant=t)
        c = full_cycle(lc, tenant=t)
        assert lc.adopt(t, c.candidate_id, "bot").version == 1
        assert lc.rollback(t, "product.clarify", "oncall") == 0
        assert [e["event"] for e in lc.store.audit_log(t, c.candidate_id)][-2:] == ["adopted", "rolled_back"]
        assert lc.store.get(o, c.candidate_id) is None and lc.store.list_candidates(o) == []  # RLS
        with pytest.raises(Exception):  # noqa: B017 - audit log is append-only
            with tenant_tx(t, pg_pool) as conn:
                conn.execute("DELETE FROM evaluation.loop_c_events WHERE tenant_id = %s", (t,))
        rs = PgReportStore(pg_pool)
        rep = run_benchmark(SimulatedRunner(), FULL, TASKS[:2], 1)
        rs.save(t, rep, 0)
        got = rs.get(t, rep.report_id)
        assert got is not None and got.kpis == rep.kpis and rs.latest(t, "full", heldout=False) is not None
        assert rs.get(o, rep.report_id) is None
    finally:
        with system_tx(pg_pool) as conn:
            for tbl in ("loop_c_events", "loop_c_adoptions", "loop_c_candidates", "benchmark_reports"):
                conn.execute(f"DELETE FROM evaluation.{tbl} WHERE tenant_id IN (%s, %s)", (t, o))


# ------------------------------------------------------------------------------------------------- gRPC
@pytest.fixture
def eval_stub() -> Iterator[ai_pb2_grpc.EvaluationServiceStub]:
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
    assert list(register(server, EvaluationDeps(SimulatedRunner(), InMemoryReportStore()))) == [
        "msn.ai.v1.EvaluationService"]
    port = server.add_insecure_port("127.0.0.1:0")
    server.start()
    ch = grpc.insecure_channel(f"127.0.0.1:{port}")
    yield ai_pb2_grpc.EvaluationServiceStub(ch)
    ch.close()
    server.stop(None)


def test_grpc_run_benchmark(eval_stub: ai_pb2_grpc.EvaluationServiceStub) -> None:
    r1 = eval_stub.RunBenchmark(ai_pb2.BenchmarkRequest(config="harness-enhanced", task_ids=["BT-001", "BT-004"],
                                                        trials=3, revision="abc", se_memory=False))
    k = json_format.MessageToDict(r1.kpis)
    assert r1.report_id.startswith("rep_") and r1.report_ref.endswith(r1.report_id)
    assert {"verified_success_rate", "task_completion_rate", "pass_at_1", "pass_hat_3"} <= set(k)
    assert k["gate_exit_code"] == 3 and k["simulated"] is True  # no SE-memory results ⇒ undecidable, never pass
    with pytest.raises(grpc.RpcError) as e:
        eval_stub.RunBenchmark(ai_pb2.BenchmarkRequest(config="nope"))
    assert e.value.code() == grpc.StatusCode.INVALID_ARGUMENT
    with pytest.raises(grpc.RpcError) as e2:
        eval_stub.RunBenchmark(ai_pb2.BenchmarkRequest(config="full", task_ids=["BT-999"]))
    assert e2.value.code() == grpc.StatusCode.INVALID_ARGUMENT


class FakeHarness(harness_pb2_grpc.HarnessServiceServicer):  # type: ignore[misc]
    def __init__(self) -> None:
        self.started: list[harness_pb2.StartTaskRequest] = []

    def StartTask(self, request: harness_pb2.StartTaskRequest, context: Any) -> harness_pb2.TaskSession:
        self.started.append(request)
        return harness_pb2.TaskSession(session_id=f"s{len(self.started)}", task_id=request.contract.task_id)

    def AwaitOutcome(self, request: harness_pb2.SessionRef, context: Any) -> harness_pb2.TaskOutcome:
        ok = request.session_id != "s2"
        return harness_pb2.TaskOutcome(
            session_id=request.session_id,
            outcome=harness_pb2.OUTCOME_READY_FOR_VERIFICATION if ok else harness_pb2.OUTCOME_ESCALATED,
            reason="" if ok else "repair_limit", inbox_item_id="" if ok else "inbox_1", evidence_ids=["ev_1"],
            usage=harness_pb2.TaskOutcome().usage.__class__(usd=0.5, tokens=1000, wall_clock_sec=600))


class PassGrader:
    def grade(self, task: BenchmarkTask, outcome: harness_pb2.TaskOutcome) -> GradeResult:
        ok = outcome.outcome == harness_pb2.OUTCOME_READY_FOR_VERIFICATION
        return GradeResult({hc.id: ok for hc in task.grading.hard_checks}, {"x": 1.0}, 1.0 if ok else 0.0)


def test_harness_runner_over_grpc() -> None:
    fake = FakeHarness()
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
    harness_pb2_grpc.add_HarnessServiceServicer_to_server(fake, server)
    port = server.add_insecure_port("127.0.0.1:0")
    server.start()
    try:
        pinned = TASKS[0].model_copy(update={"repo_snapshot": RepoSnapshot(
            fixture="fx-node-orders-api", git_ref="bench/BT-001/v1", tree_sha="a" * 40)})
        rep = run_benchmark(HarnessTaskRunner.connect(f"127.0.0.1:{port}", PassGrader(), fixtures=PinnedFixtures()), FULL, [pinned], 3)
        assert rep.per_task[0].verified == 2 and rep.kpis.interventions_by_reason == {"repair_limit": 1}
        c = fake.started[0].contract
        assert c.scope.tenant_id == "msn-bench" and c.base_commit == "a" * 40
        assert all(not a.statement.startswith("Given 101") for a in c.acceptance)  # hidden ACs stay with the grader
        assert len({r.idempotency_key for r in fake.started}) == 3
        not_graded = run_benchmark(HarnessTaskRunner.connect(f"127.0.0.1:{port}", fixtures=PinnedFixtures()), FULL, [pinned], 1)
        assert not_graded.kpis.verified_success_rate == 0.0 and not_graded.kpis.task_completion_rate == 1.0
        assert not_graded.per_task[0].hard_checks["suite"] == [None]  # not_run ≠ passed
    finally:
        server.stop(None)


def test_gate_baseline_ignores_simulated_reports() -> None:
    rs = InMemoryReportStore()
    sim = run_benchmark(SimulatedRunner(), FULL, TASKS[:1], 1)
    assert sim.metadata.simulated
    rs.save("t1", sim)
    assert rs.latest("t1", "full", heldout=False) is sim
    assert rs.latest("t1", "full", heldout=False, simulated=False) is None
    real = sim.model_copy(update={"report_id": "rep_real", "metadata": sim.metadata.model_copy(update={"simulated": False})})
    rs.save("t1", real)
    rs.save("t1", sim)  # newer simulated run must not become the baseline
    assert rs.latest("t1", "full", heldout=False, simulated=False) is real


def test_run_benchmark_gate_uses_non_simulated_baseline_only() -> None:
    class Spy(InMemoryReportStore):
        def __init__(self) -> None:
            super().__init__()
            self.kw: list[dict[str, Any]] = []

        def latest(self, tenant_id: str, config: str, heldout: bool | None = None,
                   simulated: bool | None = None) -> Any:
            self.kw.append({"heldout": heldout, "simulated": simulated})
            return super().latest(tenant_id, config, heldout, simulated)

    from msn_ai.evaluation.grpc_service import EvaluationServicer

    spy = Spy()
    servicer = EvaluationServicer(EvaluationDeps(SimulatedRunner(), spy))
    servicer.RunBenchmark(ai_pb2.BenchmarkRequest(config="full", task_ids=[TASKS[0].id], trials=1), None)
    assert spy.kw == [{"heldout": False, "simulated": False}]
