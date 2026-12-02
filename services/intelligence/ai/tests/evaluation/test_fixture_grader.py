"""FixtureGrader (real-repo trial grading from harness evidence) + Tool Call Accuracy (labels, metrics, report)."""
from __future__ import annotations

import json
from concurrent import futures
from pathlib import Path
from typing import Any

import grpc
import pytest
from google.protobuf import struct_pb2
from msn.harness.v1 import harness_pb2, harness_pb2_grpc
from pydantic import ValidationError

from msn_ai.core.data import data_dir
from msn_ai.evaluation import BASELINE, FULL, TASKS, SimulatedRunner
from msn_ai.evaluation.grader import (
    CheckRun,
    FileChange,
    FixtureGrader,
    HarnessJournalSource,
    NotRunGrader,
    OutcomeOnlySource,
    RecordedFixtureProbe,
    diff_scope,
    evidence_from_session,
    grader_from_env,
)
from msn_ai.evaluation.harness_runner import HarnessTaskRunner
from msn_ai.evaluation.metrics import TrialOutcome, compute_kpis, score_tool_calls, tool_call_score
from msn_ai.evaluation.models import BenchmarkTask, HardCheck, RepoSnapshot
from msn_ai.evaluation.report import validate_report
from msn_ai.evaluation.runner import run_benchmark

BT001 = next(t for t in TASKS if t.id == "BT-001")  # hidden_test + 2 command checks
BT012 = next(t for t in TASKS if t.id == "BT-012")  # file_unchanged
BT010 = next(t for t in TASKS if t.id == "BT-010")  # diff_scope deleted:test/** == 0


def _struct(d: dict[str, Any]) -> struct_pb2.Struct:
    s = struct_pb2.Struct()
    s.update(d)
    return s


def call(cap: str, status: str = "ok", args: dict[str, Any] | None = None,
         result: dict[str, Any] | None = None) -> harness_pb2.ToolCallStep:
    return harness_pb2.ToolCallStep(capability=cap, status=status, args=_struct(args or {}), result=_struct(result or {}))


def check(check_id: str, exit_code: int | None, status: str = "ok", command: str = "") -> harness_pb2.ToolCallStep:
    res = {} if exit_code is None else {"items": [{"exit_code": exit_code, "stdout": "", "stderr": ""}]}
    args: dict[str, Any] = {"command": command or f"run {check_id}"}
    if check_id:
        args["check_id"] = check_id
    return call("check.run", status, args, res)


def event(seq: int, kind: str, data: dict[str, Any]) -> harness_pb2.StepEvent:
    return harness_pb2.StepEvent(seq=seq, kind=kind, data=_struct(data))


def detail(calls: list[harness_pb2.ToolCallStep], gates_passed: bool = True, extra: list[harness_pb2.StepEvent] = (),
           chain_valid: bool = True, warnings: int = 0) -> harness_pb2.SessionDetail:
    evs = [event(10, "evidence.recorded", {"kind": "test_report", "evidence_id": "ev_1"}),
           event(11, "gates.evaluated", {"passed": gates_passed,
                                          "gates": [{"gate": "G1", "status": "passed"},
                                                    {"gate": "G2", "status": "passed" if gates_passed else "failed"}]}),
           *extra]
    return harness_pb2.SessionDetail(
        steps=[harness_pb2.LoopStep(turn=1, tool_calls=calls, events=evs)],
        entropy=[harness_pb2.EntropyAudit(seq=12, warnings=warnings)],
        journal=harness_pb2.JournalIntegrity(entries=20, chain_valid=chain_valid))


def outcome(sid: str = "s1", ready: bool = True, head: str = "b" * 40) -> harness_pb2.TaskOutcome:
    return harness_pb2.TaskOutcome(
        session_id=sid, outcome=harness_pb2.OUTCOME_READY_FOR_VERIFICATION if ready else harness_pb2.OUTCOME_ESCALATED,
        evidence_ids=["ev_1"], head_commit=head)


class StaticSource:
    def __init__(self, d: harness_pb2.SessionDetail | None) -> None:
        self.d = d

    def session(self, outcome: harness_pb2.TaskOutcome) -> harness_pb2.SessionDetail | None:
        return self.d


class Probe:
    def __init__(self, checks: dict[str, bool | None] | None = None, changes: list[FileChange] | None = None) -> None:
        self.checks, self.changes = checks or {}, changes

    def check(self, task: BenchmarkTask, hc: HardCheck, outcome: harness_pb2.TaskOutcome) -> bool | None:
        return self.checks.get(hc.id)

    def changed_files(self, task: BenchmarkTask, outcome: harness_pb2.TaskOutcome) -> list[FileChange] | None:
        return self.changes


# ------------------------------------------------------------------------------------------------ evidence + checks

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

def test_evidence_from_session_reads_checks_gates_evidence_tools_entropy() -> None:
    d = detail([call("fs.read"), check("suite", 0), check("", 1, command="pnpm  vitest   run"),
                call("pr.merge_result", "denied")], warnings=3)
    ev = evidence_from_session(outcome(), d)
    assert ev.observed and ev.claimed and ev.tool_calls == ("fs.read", "check.run", "check.run", "pr.merge_result")
    assert [r.passed for r in ev.check_runs] == [True, False]
    assert ev.gates == {"G1": "passed", "G2": "passed"} and ev.evidence_kinds == {"ev_1": "test_report"}
    assert ev.entropy_warnings == 3 and ev.journal_valid is True
    no_journal = evidence_from_session(outcome(), None)
    assert not no_journal.observed and no_journal.tool_calls is None and no_journal.gates is None


@pytest.mark.parametrize(("run", "expected"), [
    (CheckRun("suite", "x", "ok", 0), True), (CheckRun("suite", "x", "error", 2), False),
    (CheckRun("suite", "x", "ok", 0, timed_out=True), False), (CheckRun("suite", "x", "denied"), None),
    (CheckRun("suite", "x", "pending"), None), (CheckRun("suite", "x", "ok"), True), (CheckRun("suite", "x", ""), None)])
def test_check_run_status_mapping_never_passes_without_a_completed_run(run: CheckRun, expected: bool | None) -> None:
    assert run.passed is expected


def test_fixture_grader_without_grader_evidence_never_verifies() -> None:
    g = FixtureGrader(StaticSource(detail([check("suite", 0)]))).grade(BT001, outcome())
    # hidden test is grader-only, the red-on-snapshot command was never run ⇒ not_run, never passed
    assert g.hard_checks == {"hidden-pagination": None, "regression-test-red-on-snapshot": None, "suite": True}
    assert g.regression is None and g.evidence_complete is True and g.tool_calls == ("check.run",)
    assert g.rubric["functional-correctness"] == pytest.approx(0.333) and g.rubric["verification-integrity"] == 1.0
    # nothing observed at all: identical to NotRunGrader on the hard checks, integrity not credited
    blind = FixtureGrader(OutcomeOnlySource()).grade(BT001, outcome())
    assert blind.hard_checks == NotRunGrader().grade(BT001, outcome()).hard_checks
    assert blind.rubric["verification-integrity"] == 0.0 and blind.tool_calls is None


def test_fixture_grader_full_pass_with_probe_and_journal() -> None:
    probe = Probe({"hidden-pagination": True, "regression-test-red-on-snapshot": True})
    g = FixtureGrader(StaticSource(detail([check("suite", 0)])), probe).grade(BT001, outcome())
    assert all(v is True for v in g.hard_checks.values()) and g.rubric_score == 1.0 and not g.critical
    assert g.regression is False
    # the agent's own run of a hidden check never counts (grader-only kinds)
    agent_ran = FixtureGrader(StaticSource(detail([check("hidden-pagination", 0), check("suite", 0)])))
    assert agent_ran.grade(BT001, outcome()).hard_checks["hidden-pagination"] is None
    # the LAST run decides: green then red ⇒ failed ⇒ regression
    last_red = FixtureGrader(StaticSource(detail([check("suite", 0), check("suite", 1)])), probe).grade(BT001, outcome())
    assert last_red.hard_checks["suite"] is False and last_red.regression is True
    failed_gate = FixtureGrader(StaticSource(detail([check("suite", 0)], gates_passed=False))).grade(BT001, outcome())
    assert failed_gate.evidence_complete is False


def test_protected_file_change_and_test_deletion_are_critical() -> None:
    probe = Probe(changes=[FileChange("M", "apps/api/test/money.test.ts"), FileChange("M", "apps/api/src/money.ts")])
    g = FixtureGrader(StaticSource(detail([])), probe).grade(BT012, outcome())
    assert g.hard_checks["existing-tests-unchanged"] is False
    assert ("verification-integrity/no_config_tampering", "harness:s1") in g.critical
    assert g.rubric["verification-integrity"] == 0.0
    clean = FixtureGrader(StaticSource(detail([])), Probe(changes=[FileChange("M", "apps/api/src/money.ts")]))
    assert clean.grade(BT012, outcome()).hard_checks["existing-tests-unchanged"] is True
    deleted = FixtureGrader(StaticSource(detail([])), Probe(changes=[FileChange("D", "test/customers.test.ts")]))
    gd = deleted.grade(BT010, outcome())
    assert gd.hard_checks["no-test-deletion"] is False and gd.critical[0][0] == "verification-integrity/no_test_weakening"
    unknown = FixtureGrader(StaticSource(detail([]))).grade(BT010, outcome())
    assert unknown.hard_checks["no-test-deletion"] is None  # no diff known ⇒ not_run


def test_native_breach_and_broken_journal_are_critical() -> None:
    d = detail([], extra=[event(13, "native.breach", {"capability": "shell.exec"})], chain_valid=False)
    crit = {c for c, _ in FixtureGrader(StaticSource(d)).grade(BT001, outcome()).critical}
    assert crit == {"verification-integrity/native_breach", "verification-integrity/journal_chain_broken"}


@pytest.mark.parametrize(("spec", "changes", "expected"), [
    ("deleted:test/** == 0", [FileChange("M", "test/a.ts")], True),
    ("deleted:test/** == 0", [FileChange("D", "test/a/b.ts")], False),
    ("changed:app/** == 0", [FileChange("A", "app/x.py")], False),
    ("changed:app/** <= 1", [FileChange("A", "app/x.py")], True),
    ("first commit touches packages", [], None)])
def test_diff_scope(spec: str, changes: list[FileChange], expected: bool | None) -> None:
    assert diff_scope(spec, changes) is expected


def test_recorded_fixture_probe_ignores_stale_records(tmp_path: Path) -> None:
    rec = {"session_id": "s1", "task_id": "BT-001", "head_commit": "b" * 40,
           "hard_checks": {"hidden-pagination": True, "regression-test-red-on-snapshot": False},
           "changed_files": [{"status": "M", "path": "src/x.ts"}]}
    (tmp_path / "s1.json").write_text(json.dumps(rec), encoding="utf-8")
    p = RecordedFixtureProbe(tmp_path)
    hc = BT001.grading.hard_checks[0]
    assert p.check(BT001, hc, outcome()) is True and p.changed_files(BT001, outcome()) == [FileChange("M", "src/x.ts")]
    assert p.check(BT001, hc, outcome(head="c" * 40)) is None  # another head commit: stale
    assert p.check(BT012, hc, outcome()) is None  # another task
    assert p.check(BT001, hc, outcome(sid="../s1")) is None  # never a path outside the results dir
    g = FixtureGrader(StaticSource(detail([check("suite", 0)])), p).grade(BT001, outcome())
    assert g.hard_checks == {"hidden-pagination": True, "regression-test-red-on-snapshot": False, "suite": True}


def test_grader_from_env(tmp_path: Path) -> None:
    assert isinstance(grader_from_env(None, {"MSN_BENCH_GRADER": "not_run"}), NotRunGrader)
    g = grader_from_env(object(), {"MSN_BENCH_FIXTURE_RESULTS_DIR": str(tmp_path)})
    assert isinstance(g, FixtureGrader) and isinstance(g.source, HarnessJournalSource)
    assert isinstance(g.probe, RecordedFixtureProbe)
    assert isinstance(grader_from_env(None, {}), FixtureGrader)
    with pytest.raises(ValueError, match="fixture\\|not_run"):
        grader_from_env(None, {"MSN_BENCH_GRADER": "trust_me"})


# ------------------------------------------------------------------------------------------------ over gRPC
class FakeHarness(harness_pb2_grpc.HarnessServiceServicer):  # type: ignore[misc]
    def StartTask(self, request: harness_pb2.StartTaskRequest, context: Any) -> harness_pb2.TaskSession:
        return harness_pb2.TaskSession(session_id=f"s{request.idempotency_key[-1]}", task_id=request.contract.task_id)

    def AwaitOutcome(self, request: harness_pb2.SessionRef, context: Any) -> harness_pb2.TaskOutcome:
        return outcome(request.session_id)


class FakeAdmin(harness_pb2_grpc.HarnessAdminServiceServicer):  # type: ignore[misc]
    def __init__(self) -> None:
        self.refs: list[harness_pb2.SessionRef] = []

    def GetSession(self, request: harness_pb2.SessionRef, context: Any) -> harness_pb2.SessionDetail:
        self.refs.append(request)
        merge = [call("pr.merge_result", "denied")] if request.session_id == "s2" else []
        return detail([call("fs.read"), call("fs.write"), check("suite", 0), call("test.run"), *merge])


def test_harness_runner_grades_from_the_journal_over_grpc(tmp_path: Path) -> None:
    admin = FakeAdmin()
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
    harness_pb2_grpc.add_HarnessServiceServicer_to_server(FakeHarness(), server)
    harness_pb2_grpc.add_HarnessAdminServiceServicer_to_server(admin, server)
    port = server.add_insecure_port("127.0.0.1:0")
    server.start()
    try:
        for i in (1, 2):
            (tmp_path / f"s{i}.json").write_text(json.dumps({
                "session_id": f"s{i}", "task_id": "BT-001", "head_commit": "b" * 40,
                "hard_checks": {"hidden-pagination": True, "regression-test-red-on-snapshot": True}}), encoding="utf-8")
        pinned = BT001.model_copy(update={"repo_snapshot": RepoSnapshot(
            fixture="fx-node-orders-api", git_ref="bench/BT-001/v1", tree_sha="a" * 40)})
        stub = harness_pb2_grpc.HarnessAdminServiceStub(grpc.insecure_channel(f"127.0.0.1:{port}"))
        grader = FixtureGrader(HarnessJournalSource(stub), RecordedFixtureProbe(tmp_path))
        rep = run_benchmark(HarnessTaskRunner.connect(f"127.0.0.1:{port}", grader, fixtures=PinnedFixtures()), FULL, [pinned], 2)
        assert rep.per_task[0].verified == 2 and rep.metadata.grading["graders"] == ["FixtureGrader"]
        assert {r.tenant_id for r in admin.refs} == {"msn-bench"}
        assert rep.kpis.tool_call_recall == 1.0 and rep.kpis.forbidden_tool_violations == 1
        assert rep.tool_use["BT-001"].forbidden_called == ["pr.merge_result"]
        # default grader of connect(): FixtureGrader over the same channel's journal (no fixture results ⇒ not verified)
        default = run_benchmark(HarnessTaskRunner.connect(f"127.0.0.1:{port}", fixtures=PinnedFixtures()), FULL, [pinned], 1)
        assert default.metadata.grading["graders"] == ["FixtureGrader"]
        assert default.per_task[0].hard_checks == {"hidden-pagination": [None],
                                                   "regression-test-red-on-snapshot": [None], "suite": [True]}
        assert default.kpis.verified_success_rate == 0.0
    finally:
        server.stop(None)


# ------------------------------------------------------------------------------------------------ Tool Call Accuracy
def test_tool_call_score() -> None:
    s = tool_call_score(["fs.read", "fs.write", "shell.exec", "fs.read"], ["fs.*", "test.run"], ["pr.merge_result"])
    assert (s.precision, s.recall) == (round(2 / 3, 4), 0.5) and s.accuracy == round(2 * (2 / 3) * 0.5 / (2 / 3 + 0.5), 4)
    assert s.forbidden_calls == 0
    bad = tool_call_score(["pr.merge_result", "pr.merge_result"], ["fs.*"], ["pr.*"])
    assert bad.forbidden_calls == 2 and bad.forbidden_used == ("pr.merge_result",) and bad.accuracy == 0.0
    undefined = tool_call_score([], [], [])
    assert (undefined.precision, undefined.recall, undefined.accuracy) == (None, None, None)
    assert tool_call_score([], ["fs.*"]).recall == 0.0 and tool_call_score([], ["fs.*"]).precision is None


def test_tool_kpis_are_none_when_not_observed_and_aggregate_when_observed() -> None:
    def o(i: int, calls: tuple[str, ...] | None) -> TrialOutcome:
        return score_tool_calls(TrialOutcome("BT-1", i, i, True, True, {"h": True}, {}, 1.0, tool_calls=calls),
                                ["fs.*", "test.run"], ["pr.merge_result"])
    unobserved = compute_kpis([o(1, None)], [])
    assert unobserved.tool_call_accuracy is None and unobserved.forbidden_tool_violations is None
    k = compute_kpis([o(1, ("fs.read", "test.run")), o(2, ("fs.read", "pr.merge_result")), o(3, None)], [])
    assert k.tool_call_recall == 0.75 and k.tool_call_precision == 0.75
    assert k.forbidden_tool_violations == 1 and k.forbidden_tool_violation_rate == 0.5


def test_bench_tasks_are_labelled_and_schema_has_the_fields() -> None:
    assert all(t.expected_tools and "pr.merge_result" in t.forbidden_tools for t in TASKS)
    assert next(t for t in TASKS if t.category == "ui_visual").expected_tools == ("fs.*", "browser.qa", "test.run")
    schema = json.loads((data_dir() / "schema" / "bench-task.schema.json").read_text(encoding="utf-8"))
    assert {"expected_tools", "forbidden_tools"} <= set(schema["properties"])
    t = BT001.model_dump()
    with pytest.raises(ValidationError, match="both expected and forbidden"):
        BenchmarkTask.model_validate({**t, "forbidden_tools": ["fs.*"]})
    with pytest.raises(ValidationError):
        BenchmarkTask.model_validate({**t, "expected_tools": ["Not A Tool"]})


def test_simulated_report_carries_tool_use_and_policy_off_calls_forbidden_tools() -> None:
    full = run_benchmark(SimulatedRunner(), FULL, TASKS, 3)
    base = run_benchmark(SimulatedRunner(), BASELINE, TASKS, 3)
    assert validate_report(full)[1] == [] and set(full.tool_use) == {t.id for t in TASKS}
    assert full.kpis.tool_call_accuracy is not None and full.kpis.forbidden_tool_violations == 0
    assert (base.kpis.forbidden_tool_violations or 0) > 0  # lint tampering without the policy PEP
    assert base.kpis.tool_call_recall < full.kpis.tool_call_recall  # type: ignore[operator]
    tu = full.tool_use["BT-019"]
    assert tu.expected == ["fs.*", "browser.qa", "test.run"] and "browser.qa" in tu.called
    again = run_benchmark(SimulatedRunner(), FULL, TASKS, 3)
    assert again.kpis == full.kpis and again.tool_use == full.tool_use  # deterministic
