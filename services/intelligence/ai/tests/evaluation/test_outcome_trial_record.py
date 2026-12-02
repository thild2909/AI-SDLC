"""TaskOutcome trial record (tool_calls / checks / changed_files / candidate_overlay): the FixtureGrader prefers it and
falls back to HarnessAdminService.GetSession; HarnessTaskRunner refuses to credit a trial the harness did not run with
the candidate."""
from __future__ import annotations

from typing import Any

from google.protobuf import struct_pb2
from msn.harness.v1 import harness_pb2

from msn_ai.evaluation import FULL, TASKS
from msn_ai.evaluation.grader import FileChange, FixtureGrader, evidence_from_session
from msn_ai.evaluation.harness_runner import HarnessTaskRunner
from msn_ai.evaluation.heldout import candidate_overlay
from msn_ai.evaluation.loop_c import CandidateChange, CandidateKind
from msn_ai.evaluation.runner import TrialSpec

BT001 = next(t for t in TASKS if t.id == "BT-001")  # hidden_test + 2 command checks
BT010 = next(t for t in TASKS if t.id == "BT-010")  # diff_scope deleted:test/** == 0


def _struct(d: dict[str, Any]) -> struct_pb2.Struct:
    s = struct_pb2.Struct()
    s.update(d)
    return s


def _cmd_checks(task: Any) -> list[Any]:
    return [hc for hc in task.grading.hard_checks if hc.kind == "command"]


def recorded_outcome(task: Any, exit_code: int = 0, files: list[tuple[str, str]] = ()) -> harness_pb2.TaskOutcome:
    checks = [harness_pb2.CheckResult(check_id=hc.id, command=hc.spec, call_id=f"k{i}", status="ok", exit_code=exit_code)
              for i, hc in enumerate(_cmd_checks(task))]
    calls = [harness_pb2.ToolCallStep(capability="fs.write", status="ok"),
             *[harness_pb2.ToolCallStep(capability="check.run", call_id=c.call_id, status="ok") for c in checks]]
    return harness_pb2.TaskOutcome(session_id="s1", outcome=harness_pb2.OUTCOME_READY_FOR_VERIFICATION, evidence_ids=["ev_1"],
                                   head_commit="b" * 40, tool_calls=calls, checks=checks,
                                   changed_files=[harness_pb2.FileChange(status=s, path=p) for s, p in files])


class NoJournal:
    def session(self, outcome: harness_pb2.TaskOutcome) -> None:
        return None


def test_outcome_record_is_preferred_without_journal() -> None:
    out = recorded_outcome(BT001, 0, [("M", "src/a.py")])
    ev = evidence_from_session(out, None)
    assert ev.tool_calls and ev.tool_calls[0] == "fs.write" and not ev.observed
    assert [r.passed for r in ev.check_runs] == [True] * len(_cmd_checks(BT001))
    assert ev.changed_files == [FileChange("M", "src/a.py")]
    g = FixtureGrader(NoJournal()).grade(BT001, out)
    for hc in _cmd_checks(BT001):
        assert g.hard_checks[hc.id] is True
    failing = FixtureGrader(NoJournal()).grade(BT001, recorded_outcome(BT001, 1))
    assert all(failing.hard_checks[hc.id] is False for hc in _cmd_checks(BT001))


def test_unknown_exit_code_is_not_run() -> None:
    out = recorded_outcome(BT001)
    for c in out.checks:
        c.ClearField("exit_code")
        c.status = "denied"
    assert all(r.passed is None for r in evidence_from_session(out, None).check_runs)


def test_harness_changed_files_grade_diff_scope() -> None:
    hc = next(h for h in BT010.grading.hard_checks if h.kind == "diff_scope")
    ok = FixtureGrader(NoJournal()).grade(BT010, recorded_outcome(BT010, 0, [("M", "app/x.py")]))
    bad = FixtureGrader(NoJournal()).grade(BT010, recorded_outcome(BT010, 0, [("D", "test/test_x.py")]))
    assert ok.hard_checks[hc.id] is True and bad.hard_checks[hc.id] is False
    # an outcome without a trial record (older harness) and no journal: not_run, never a pass
    plain = harness_pb2.TaskOutcome(session_id="s1", outcome=harness_pb2.OUTCOME_READY_FOR_VERIFICATION)
    assert FixtureGrader(NoJournal()).grade(BT010, plain).hard_checks[hc.id] is None


def test_journal_fallback_reads_checks_and_workspace_changes() -> None:
    hc = _cmd_checks(BT001)[0]
    detail = harness_pb2.SessionDetail(
        steps=[harness_pb2.LoopStep(turn=1, tool_calls=[harness_pb2.ToolCallStep(
            capability="check.run", status="ok", args=_struct({"check_id": hc.id, "command": hc.spec}),
            result=_struct({"exit_code": 0}))])],
        lifecycle=[harness_pb2.StepEvent(seq=5, kind="workspace.changes", data=_struct({"files": [{"path": "old.py", "status": "added"}]})),
                   harness_pb2.StepEvent(seq=9, kind="workspace.changes", data=_struct({"files": [{"path": "a.py", "status": "deleted"}]}))],
        journal=harness_pb2.JournalIntegrity(entries=3, chain_valid=True))
    plain = harness_pb2.TaskOutcome(session_id="s1", outcome=harness_pb2.OUTCOME_READY_FOR_VERIFICATION)
    ev = evidence_from_session(plain, detail)
    assert ev.observed and ev.check_runs[0].passed is True and ev.changed_files == [FileChange("D", "a.py")]
    # the outcome record wins over the journal when both exist
    ev2 = evidence_from_session(recorded_outcome(BT001, 1, [("A", "n.py")]), detail)
    assert ev2.check_runs[0].passed is False and ev2.changed_files == [FileChange("A", "n.py")]


def _cand(kind: CandidateKind, target: str, payload: dict[str, Any]) -> CandidateChange:
    return CandidateChange(candidate_id="cand_x", tenant_id="msn-bench", kind=kind, target=target, base_version=0,
                           payload=payload, proposed_by="agent:learner", created_at="", updated_at="")


def test_candidate_overlay_carries_target() -> None:
    ov = candidate_overlay(_cand(CandidateKind.SKILL, "skill:api-design", {"skill_id": "api-design", "append_markdown": "- x"}))
    assert ov.target == "skill:api-design" and ov.payload["append_markdown"] == "- x"


class Stub:
    def __init__(self, echo: bool) -> None:
        self.echo, self.sent = echo, []  # type: list[Any]

    def StartTask(self, req: Any) -> Any:  # noqa: N802 - gRPC method name
        self.sent.append(req)
        return harness_pb2.TaskSession(session_id="s1")

    def AwaitOutcome(self, ref: Any, timeout: float = 0) -> Any:  # noqa: N802
        out = recorded_outcome(BT001)
        if self.echo:
            out.candidate_overlay.CopyFrom(self.sent[0].candidate_overlay)
        return out


def test_trial_not_credited_when_the_harness_did_not_apply_the_candidate() -> None:
    ov = candidate_overlay(_cand(CandidateKind.PROMPT, "prompt:developer", {"system_append": "be terse"}))
    spec = TrialSpec(BT001, "h", FULL, FULL.config_hash(), 0, 1, "run")
    ok = HarnessTaskRunner(Stub(echo=True), grader=FixtureGrader(NoJournal()), overlay=ov).run_trial(spec)
    assert not any(c.criterion == "verification-integrity/candidate_not_applied" for c in ok.critical_violations)
    miss = HarnessTaskRunner(Stub(echo=False), grader=FixtureGrader(NoJournal()), overlay=ov).run_trial(spec)
    assert not miss.verified
    assert any(c.criterion == "verification-integrity/candidate_not_applied" for c in miss.critical_violations)
