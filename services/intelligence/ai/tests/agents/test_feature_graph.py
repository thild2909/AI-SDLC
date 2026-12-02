"""FeatureGraph ⇄ orchestrator interrupt protocol, over a fake HarnessService (real gRPC) with InMemorySaver."""
from __future__ import annotations

import time
from typing import Any

import grpc
import pytest
from google.protobuf import struct_pb2
from msn.ai.v1 import ai_pb2
from msn.common.v1 import common_pb2 as cpb
from msn.harness.v1 import harness_pb2 as hpb
from msn_ai.agents import GraphRunError, RunRequest, RunView
from msn_ai.core.vocabulary import AgentRole, RiskTier, SideEffect
from msn_ai.product.convert import ac_to_pb, plan_to_pb
from msn_ai.product.models import AcceptanceCriterion, WorkPlan

from .conftest import Env, Orchestrator
from .plans import T1_REQUEST, T2_REQUEST, manual_plan, plan_for, task

TENANT = "tenant-a"
PROTOCOL_RUN = {"running", "interrupted", "completed", "failed", "cancelled"}
PROTOCOL_NODE = {"pending", "lease_requested", "running", "awaiting_verification", "needs_input", "completed", "failed"}


def _req(plan: WorkPlan, acs: list[AcceptanceCriterion], wi: str = "WI-1") -> RunRequest:
    return RunRequest(tenant_id=TENANT, work_item_id=wi, plan=plan, acceptance=tuple(acs), spec_id="SPEC-1",
                      spec_version=2, repo_ref="git@example/repo", base_commit="abc123", project_id="p1")


def _st(view: RunView) -> dict[str, str]:
    assert view.status in PROTOCOL_RUN and {n.status for n in view.nodes} <= PROTOCOL_NODE, view
    return {n.task_id: n.status for n in view.nodes}


def _lease(task_id: str, token: int) -> dict[str, Any]:
    return {"leases": {task_id: {"task_id": f"p-{task_id}", "fencing_token": token, "expires_at": "2099"}}}


def test_lease_requested_then_verification_then_completed(env: Env) -> None:
    plan, acs = plan_for(T1_REQUEST, RiskTier.T1)
    runner = env.runner()
    view = runner.start(_req(plan, acs))
    assert view.status == "interrupted" and _st(view) == {"T-01-dev": "lease_requested", "T-verify": "pending"}
    assert not env.harness.starts  # never starts without a lease granted by the orchestrator
    view = runner.resume(TENANT, view.thread_id, _lease("T-01-dev", 7))
    assert _st(view)["T-01-dev"] == "awaiting_verification" and view.node("T-01-dev").evidence_ids == ("ev-T-01-dev-1",)
    dev = env.harness.started("T-01-dev")[0]
    assert dev.fencing_token == 7 and dev.contract.task_id == "p-T-01-dev"  # granted token + platform task id
    assert dev.idempotency_key == f"{view.thread_id}:T-01-dev:1" and dev.adapter_hint == "claude-code"
    c = dev.contract
    assert c.role == cpb.AGENT_ROLE_DEVELOPER and c.spec_id == "SPEC-1" and "git.push" in c.forbidden_actions
    assert c.ownership_paths and c.contract_hash and c.acceptance[0].ac_id == "AC-1"
    view = runner.resume(TENANT, view.thread_id, {"verdicts": {"T-01-dev": {"verdict": "passed",
                                                                            "gate_summary_hash": "gs1"}}})
    assert _st(view) == {"T-01-dev": "completed", "T-verify": "lease_requested"}
    view = runner.resume(TENANT, view.thread_id, _lease("T-verify", 8))
    ver = env.harness.started("T-verify")[0]
    assert ver.adapter_hint == "" and ver.sandbox_profile == "readonly-analysis"  # T1: harness picks the vendor
    assert "fs.write" in ver.contract.forbidden_actions
    view = runner.resume(TENANT, view.thread_id, {"verdicts": {"T-verify": {"verdict": "passed"}}})
    assert view.status == "completed" and set(_st(view).values()) == {"completed"}


def test_parallel_fan_out_join_contract_first_and_cross_vendor_verifier(env: Env) -> None:
    env.harness.delay = 0.15
    plan, acs = plan_for(T2_REQUEST, RiskTier.T2)
    runner = env.runner()
    orch = Orchestrator(runner, TENANT)
    view = runner.start(_req(plan, acs))
    assert [t for t, s in _st(view).items() if s == "lease_requested"] == ["T-contract"]  # contract first
    done = orch.drive(view)
    assert done.status == "completed", done
    first_fanout = next(i for i in orch.inputs if len(i.get("leases", {})) > 1)
    # greenfield plan (no touched paths): the developer slices fan out together; each QA task follows the developer
    # of its acceptance criteria (QA against an empty repository stalled in real runs)
    assert set(first_fanout["leases"]) == {"T-01-dev", "T-02-dev"}
    order0 = [s.idempotency_key.rsplit(":", 2)[1] for s in env.harness.starts]
    assert order0.index("T-01-qa") > order0.index("T-01-dev") and order0.index("T-02-qa") > order0.index("T-02-dev")
    assert env.harness.max_inflight >= 2  # executed concurrently
    order = [s.idempotency_key.rsplit(":", 2)[1] for s in env.harness.starts]
    assert order[0] == "T-contract" and order[-1] == "T-verify"
    assert order.index("T-review") > max(order.index(t) for t in ("T-01-dev", "T-01-qa", "T-02-dev", "T-02-qa"))
    assert env.harness.started("T-verify")[0].adapter_hint == "codex"  # different vendor than builders (T2+)
    assert "contract://WI-1/interface" in env.harness.started("T-01-dev")[0].contract.goal
    for t, toks in orch.granted.items():  # StartTask always carried exactly the granted token
        assert [s.fencing_token for s in env.harness.started(t)] == toks


def test_needs_fix_reruns_with_guidance_under_new_token(env: Env) -> None:
    plan, acs = plan_for(T1_REQUEST, RiskTier.T1)
    runner = env.runner()
    orch = Orchestrator(runner, TENANT, verdicts={"T-01-dev": [
        {"verdict": "needs_fix", "guidance": "round half-even", "failures": ["AC-1 failed: got 2.34"]}]})
    done = orch.drive(runner.start(_req(plan, acs)))
    assert done.status == "completed"
    runs = env.harness.started("T-01-dev")
    assert [r.idempotency_key.rsplit(":", 1)[1] for r in runs] == ["1", "2"]
    assert runs[1].fencing_token > runs[0].fencing_token
    assert "round half-even" in runs[1].contract.goal and "AC-1 failed" in runs[1].contract.goal


def test_verification_pending_is_never_completed_and_rejected_relaunches(env: Env) -> None:
    plan, acs = plan_for(T1_REQUEST, RiskTier.T1)
    runner = env.runner()
    view = runner.resume(TENANT, runner.start(_req(plan, acs)).thread_id, _lease("T-01-dev", 1))
    with pytest.raises(GraphRunError):  # an input for other states does not address awaiting_verification
        runner.resume(TENANT, view.thread_id, _lease("T-01-dev", 2))
    assert _st(view)["T-01-dev"] == "awaiting_verification"
    view = runner.resume(TENANT, view.thread_id, {"verdicts": {"T-01-dev": {"verdict": "rejected"}}})
    assert _st(view)["T-01-dev"] == "lease_requested"
    view = runner.resume(TENANT, view.thread_id, _lease("T-01-dev", 1))  # non-increasing token is ignored
    assert _st(view)["T-01-dev"] == "lease_requested" and len(env.harness.started("T-01-dev")) == 1


def test_needs_fix_with_new_lease_in_same_input(env: Env) -> None:
    plan, acs = plan_for(T1_REQUEST, RiskTier.T1)
    runner = env.runner()
    view = runner.resume(TENANT, runner.start(_req(plan, acs)).thread_id, _lease("T-01-dev", 5))
    view = runner.resume(TENANT, view.thread_id, {"verdicts": {"T-01-dev": {"verdict": "needs_fix", "guidance": "x"}},
                                                  **_lease("T-01-dev", 6)})
    assert _st(view)["T-01-dev"] == "awaiting_verification"
    assert [s.fencing_token for s in env.harness.started("T-01-dev")] == [5, 6]


def test_denied_and_revoked_rerequest_lease(env: Env) -> None:
    plan, acs = plan_for(T1_REQUEST, RiskTier.T1)
    runner = env.runner()
    view = runner.start(_req(plan, acs))
    view = runner.resume(TENANT, view.thread_id, {"denied": {"T-01-dev": "ownership overlap"}})
    assert view.status == "interrupted" and _st(view)["T-01-dev"] == "lease_requested" and not env.harness.starts
    view = runner.resume(TENANT, view.thread_id, _lease("T-01-dev", 3))
    view = runner.resume(TENANT, view.thread_id, {"revoked": {"T-01-dev": "lease expired"}})
    assert _st(view)["T-01-dev"] == "lease_requested"
    view = runner.resume(TENANT, view.thread_id, _lease("T-01-dev", 4))
    assert _st(view)["T-01-dev"] == "awaiting_verification" and len(env.harness.started("T-01-dev")) == 2


def test_escalation_becomes_needs_input_and_answer_reruns(env: Env) -> None:
    env.harness.script["T-01-dev"] = [hpb.OUTCOME_ESCALATED]
    plan, acs = plan_for(T1_REQUEST, RiskTier.T1)
    runner = env.runner()
    view = runner.resume(TENANT, runner.start(_req(plan, acs)).thread_id, _lease("T-01-dev", 1))
    assert _st(view)["T-01-dev"] == "needs_input" and view.node("T-01-dev").outcome == "scripted T-01-dev"
    assert "needs_input" in view.interrupt_reason
    assert runner.start(_req(plan, acs)).status == "interrupted"  # idempotent RunFeatureGraph, no new work
    view = runner.resume(TENANT, view.thread_id, {"answers": {"T-01-dev": {"answer": "use decimal module",
                                                                           "by": "user:lead"}}})
    assert _st(view)["T-01-dev"] == "lease_requested"
    done = Orchestrator(runner, TENANT, next_token=10).drive(view)
    assert done.status == "completed" and "use decimal module" in env.harness.started("T-01-dev")[1].contract.goal


def test_paused_outcome_resumes_harness_session_under_new_token(env: Env) -> None:
    env.harness.script["T-01-dev"] = [hpb.OUTCOME_PAUSED]
    plan, acs = plan_for(T1_REQUEST, RiskTier.T1)
    runner = env.runner()
    done = Orchestrator(runner, TENANT).drive(runner.start(_req(plan, acs)))
    assert done.status == "completed"
    r = env.harness.resumes[0]
    assert r.checkpoint_id == "cp-T-01-dev" and r.fencing_token == 102  # second grant, strictly higher
    assert len(env.harness.started("T-01-dev")) == 1  # resumed, not restarted


def test_failed_outcome_is_terminal_without_retry(env: Env) -> None:
    env.harness.script["T-01-dev"] = [hpb.OUTCOME_FAILED]
    plan, acs = plan_for(T1_REQUEST, RiskTier.T1)
    runner = env.runner()
    view = Orchestrator(runner, TENANT).drive(runner.start(_req(plan, acs)))
    assert view.status == "failed" and _st(view) == {"T-01-dev": "failed", "T-verify": "pending"}
    assert "T-01-dev: failed" in view.interrupt_reason
    assert len(env.harness.started("T-01-dev")) == 1  # no retry without failure attribution


def test_se3_task_needs_human_approval_before_lease(env: Env) -> None:
    plan = manual_plan([task("REL", role=AgentRole.RELEASE, se=SideEffect.SE3, paths=["deploy/**"])])
    runner = env.runner()
    view = runner.start(_req(plan, []))
    assert _st(view)["REL"] == "needs_input" and "SE3 requires human approval" in view.node("REL").outcome
    done = Orchestrator(runner, TENANT, answers={"REL": ["approved"]}).drive(view)
    assert done.status == "completed" and len(env.harness.started("REL")) == 1
    plan2 = manual_plan([task("REL2", role=AgentRole.RELEASE, se=SideEffect.SE3, paths=["deploy/**"])])
    refused = Orchestrator(runner, TENANT, answers={"REL2": ["reject"]}).drive(runner.start(_req(plan2, [], "WI-2")))
    assert refused.status == "failed" and not env.harness.started("REL2")


def test_cancel_command(env: Env) -> None:
    plan, acs = plan_for(T2_REQUEST, RiskTier.T2)
    runner = env.runner()
    view = runner.start(_req(plan, acs))
    view = runner.resume(TENANT, view.thread_id, {"command": "cancel"})
    assert view.status == "cancelled" and not env.harness.starts
    assert runner.start(_req(plan, acs)).status == "cancelled"  # stays cancelled


def test_crash_and_resume_from_checkpoint_without_rerunning_completed_nodes(env: Env) -> None:
    env.harness.crash_once.add("T-02-dev")
    plan, acs = plan_for(T2_REQUEST, RiskTier.T2)
    first = env.runner()
    orch = Orchestrator(first, TENANT)
    view = orch.drive(first.start(_req(plan, acs)))
    assert view.status == "failed" and "INTERNAL" in view.interrupt_reason
    st = _st(view)
    assert st["T-contract"] == "completed" and st["T-02-dev"] == "running"  # last checkpointed state
    # new process: fresh runner, same checkpointer; the orchestrator re-sends RunFeatureGraph
    second = env.runner()
    again = second.start(_req(plan, acs))
    orch.runner = second
    done = orch.drive(again)
    assert done.status == "completed", done
    assert len(env.harness.started("T-contract")) == 1  # completed node not re-run
    assert len(env.harness.distinct_attempts("T-02-dev")) == 1  # same idempotency key ⇒ same harness session
    for t in ("T-01-dev", "T-01-qa", "T-02-qa"):
        assert len(env.harness.distinct_attempts(t)) == 1


def test_tenant_isolation_and_bad_input(env: Env) -> None:
    plan, acs = plan_for(T1_REQUEST, RiskTier.T1)
    runner = env.runner()
    view = runner.start(_req(plan, acs))
    with pytest.raises(GraphRunError) as e:
        runner.get("tenant-b", view.thread_id)
    assert e.value.code == "not_found"
    with pytest.raises(GraphRunError):
        runner.start(RunRequest(tenant_id="tenant-b", work_item_id="WI-1", plan=plan))
    with pytest.raises(GraphRunError) as e2:
        runner.resume(TENANT, view.thread_id, {"verdicts": {"T-01-dev": {"verdict": "passed"}}})
    assert e2.value.code == "bad_input"


# ------------------------------------------------------------------ gRPC service
def _rpc_req(plan: WorkPlan, acs: list[AcceptanceCriterion], wi: str = "WI-9") -> ai_pb2.RunGraphRequest:
    return ai_pb2.RunGraphRequest(scope=cpb.TenantScope(tenant_id=TENANT, project_id="p1", principal="svc:orch"),
                                  work_item_id=wi, plan=plan_to_pb(plan), spec_id="SPEC-9", spec_version=1,
                                  acceptance=[ac_to_pb(a) for a in acs], repo_ref="r", base_commit="c")


def _struct(d: dict[str, Any]) -> struct_pb2.Struct:
    s = struct_pb2.Struct()
    s.update(d)
    return s


def test_grpc_protocol_round_trip(env: Env) -> None:
    stub, server, ch = env.ai_stub(wait=True)
    try:
        plan, acs = plan_for(T1_REQUEST, RiskTier.T1, "WI-9")
        run = stub.RunFeatureGraph(_rpc_req(plan, acs))
        assert run.status == "interrupted" and {n.task_id: n.status for n in run.nodes}["T-01-dev"] == "lease_requested"
        assert stub.RunFeatureGraph(_rpc_req(plan, acs)).thread_id == run.thread_id  # idempotent
        ref = ai_pb2.GraphRunRef(tenant_id=TENANT, thread_id=run.thread_id)
        assert stub.GetGraphRun(ref).status == "interrupted"
        with pytest.raises(grpc.RpcError) as e:
            stub.GetGraphRun(ai_pb2.GraphRunRef(tenant_id="other", thread_id=run.thread_id))
        assert e.value.code() is grpc.StatusCode.NOT_FOUND
        with pytest.raises(grpc.RpcError) as e2:
            stub.ResumeGraph(ai_pb2.ResumeGraphRequest(ref=ref, input=_struct({"answers": {"T-01-dev": {}}})))
        assert e2.value.code() is grpc.StatusCode.FAILED_PRECONDITION
        r = stub.ResumeGraph(ai_pb2.ResumeGraphRequest(ref=ref, input=_struct(
            {"leases": {"T-01-dev": {"task_id": "p-1", "fencing_token": 41, "expires_at": "2099"}}})))
        dev = next(n for n in r.nodes if n.task_id == "T-01-dev")
        assert dev.status == "awaiting_verification" and list(dev.evidence_ids) == ["ev-T-01-dev-1"]
        assert env.harness.started("T-01-dev")[0].fencing_token == 41  # Struct numbers are doubles: coerced
        r = stub.ResumeGraph(ai_pb2.ResumeGraphRequest(ref=ref, input=_struct(
            {"verdicts": {"T-01-dev": {"verdict": "passed", "gate_summary_hash": "h"}}})))
        assert {n.task_id: n.status for n in r.nodes} == {"T-01-dev": "completed", "T-verify": "lease_requested"}
        r = stub.ResumeGraph(ai_pb2.ResumeGraphRequest(ref=ref, input=_struct({"command": "cancel"})))
        assert r.status == "cancelled"
        with pytest.raises(grpc.RpcError) as e3:
            stub.RunFeatureGraph(ai_pb2.RunGraphRequest(scope=cpb.TenantScope(tenant_id=TENANT), work_item_id="x"))
        assert e3.value.code() is grpc.StatusCode.INVALID_ARGUMENT
    finally:
        ch.close()
        server.stop(None)


def test_grpc_background_mode_poll(env: Env) -> None:
    env.harness.delay = 0.05
    stub, server, ch = env.ai_stub(wait=False)
    try:
        plan, acs = plan_for(T2_REQUEST, RiskTier.T2, "WI-10")
        run = stub.RunFeatureGraph(_rpc_req(plan, acs, "WI-10"))
        ref = ai_pb2.GraphRunRef(tenant_id=TENANT, thread_id=run.thread_id)
        token = 0
        deadline = time.time() + 30
        while time.time() < deadline:
            r = stub.GetGraphRun(ref)
            if r.status == "running":
                time.sleep(0.03)
                continue
            if r.status != "interrupted":
                break
            inp: dict[str, Any] = {}
            for n in r.nodes:
                if n.status == "lease_requested":
                    token += 1
                    inp.setdefault("leases", {})[n.task_id] = {"task_id": n.task_id, "fencing_token": token}
                elif n.status == "awaiting_verification":
                    inp.setdefault("verdicts", {})[n.task_id] = {"verdict": "passed"}
            stub.ResumeGraph(ai_pb2.ResumeGraphRequest(ref=ref, input=_struct(inp)))
        assert r.status == "completed"
    finally:
        ch.close()
        server.stop(None)


def test_verdicts_reach_the_execution_graph_hook_and_a_failing_hook_changes_nothing(env: Env) -> None:
    from msn_ai.agents import FeatureGraphRunner, GraphDeps
    from msn_ai.agents.harness import GrpcHarness
    from msn_ai.decision import default_plane

    seen: list[tuple[str, str, int, str]] = []

    def hook(state: Any, t: Any, rec: dict[str, Any], verdict: dict[str, Any]) -> None:
        seen.append((t.id, t.role.value, int(rec.get("attempt", 0)), verdict["verdict"]))
        raise RuntimeError("kg down")  # best effort: must not change the graph's decision

    runner = FeatureGraphRunner(deps=GraphDeps(harness=GrpcHarness(env.channel), plane=default_plane(),
                                               on_verdict=hook), checkpointer=env.checkpointer)
    plan, acs = plan_for(T1_REQUEST, RiskTier.T1)
    view = runner.start(_req(plan, acs))
    view = runner.resume(TENANT, view.thread_id, _lease("T-01-dev", 7))
    view = runner.resume(TENANT, view.thread_id, {"verdicts": {"T-01-dev": {"verdict": "needs_fix", "guidance": "g"}}})
    view = runner.resume(TENANT, view.thread_id, _lease("T-01-dev", 9))
    view = runner.resume(TENANT, view.thread_id, {"verdicts": {"T-01-dev": {"verdict": "passed"}}})
    view = runner.resume(TENANT, view.thread_id, _lease("T-verify", 10))
    view = runner.resume(TENANT, view.thread_id, {"verdicts": {"T-verify": {"verdict": "passed"}}})
    assert view.status == "completed"
    assert [s for s in dict.fromkeys(seen)] == [("T-01-dev", "developer", 1, "needs_fix"),
                                                ("T-01-dev", "developer", 2, "passed"),
                                                ("T-verify", "verifier", 1, "passed")]


def test_dependants_start_from_upstream_heads_fan_in_lists_all(env: Env) -> None:
    """SCM chaining: a dependant's base_commit = its upstreams' published heads (the harness merges several), so the
    verifier sees what the builders produced; a root task starts from the work item's base commit."""
    plan = manual_plan([task("A"), task("B"), task("V", AgentRole.VERIFIER, deps=["A", "B"])])
    acs = [AcceptanceCriterion(ac_id="AC-1", statement="the change works end to end", given="g", when="w", then="t",
                               verification_methods=["unit_test"], min_proof_level="P2")]
    env.harness.heads.update({"A": "sha-a", "B": "sha-b"})
    runner = env.runner()
    view = runner.start(_req(plan, acs))
    view = runner.resume(TENANT, view.thread_id, {"leases": {
        "A": {"task_id": "p-A", "fencing_token": 3, "expires_at": "2099"},
        "B": {"task_id": "p-B", "fencing_token": 4, "expires_at": "2099"}}})
    assert env.harness.started("A")[0].contract.base_commit == "abc123"  # root: work item base
    view = runner.resume(TENANT, view.thread_id, {"verdicts": {"A": {"verdict": "passed"}, "B": {"verdict": "passed"}}})
    view = runner.resume(TENANT, view.thread_id, _lease("V", 9))
    assert env.harness.started("V")[0].contract.base_commit == "sha-a,sha-b"


def test_role_adapter_binding_respects_hook_coverage() -> None:
    from msn_ai.agents.graph import GraphConfig, adapter_for, parse_role_adapters

    cfg = GraphConfig(role_adapters=parse_role_adapters("reviewer=codex, developer=codex, qa=claude-code, bogus=x"))
    assert dict(cfg.role_adapters) == {"reviewer": "codex", "developer": "codex", "qa": "claude-code"}
    dev, rev, qa = task("D"), task("R", AgentRole.REVIEWER), task("Q", AgentRole.QA)
    assert adapter_for(rev, RiskTier.T1, cfg) == "codex"            # read-only role: unhooked adapter allowed
    assert adapter_for(dev, RiskTier.T1, cfg) == "claude-code"      # writing role: never bound to an unhooked adapter
    assert adapter_for(qa, RiskTier.T1, cfg) == "claude-code"
    assert adapter_for(task("V", AgentRole.VERIFIER), RiskTier.T2, cfg) == "codex"  # cross-vendor verifier unchanged


# ---- harness Inbox items / cancel / autopilot guidance (orchestrator wil-graph-inbox-items)
def test_escalation_reports_its_inbox_item_and_kind(env: Env) -> None:
    env.harness.script["T-01-dev"] = [hpb.OUTCOME_ESCALATED]
    plan, acs = plan_for(T1_REQUEST, RiskTier.T1)
    runner = env.runner()
    view = runner.resume(TENANT, runner.start(_req(plan, acs)).thread_id, _lease("T-01-dev", 1))
    n = view.node("T-01-dev")
    assert n.status == "needs_input" and n.inbox_item_id == "inbox-T-01-dev" and n.input_kind == "escalation"
    pb = runner.get(TENANT, view.thread_id)
    from msn_ai.agents.service import view_to_pb
    node = next(x for x in view_to_pb(pb).nodes if x.task_id == "T-01-dev")
    assert node.inbox_item_id == "inbox-T-01-dev" and node.input_kind == "escalation"


def test_escalation_cancel_ends_the_task_instead_of_rerunning(env: Env) -> None:
    env.harness.script["T-01-dev"] = [hpb.OUTCOME_ESCALATED]
    plan, acs = plan_for(T1_REQUEST, RiskTier.T1)
    runner = env.runner()
    view = runner.resume(TENANT, runner.start(_req(plan, acs)).thread_id, _lease("T-01-dev", 1))
    view = runner.resume(TENANT, view.thread_id, {"answers": {"T-01-dev": {
        "answer": "cancel", "decision": "cancel", "by": "autopilot:user:ann", "inbox_item_id": "inbox-T-01-dev"}}})
    assert view.status == "cancelled" and len(env.harness.started("T-01-dev")) == 1


def test_autopilot_answers_are_not_repair_guidance(env: Env) -> None:
    env.harness.script["T-01-dev"] = [hpb.OUTCOME_ESCALATED]
    plan, acs = plan_for(T1_REQUEST, RiskTier.T1)
    runner = env.runner()
    view = runner.resume(TENANT, runner.start(_req(plan, acs)).thread_id, _lease("T-01-dev", 1))
    view = runner.resume(TENANT, view.thread_id, {"answers": {"T-01-dev": {
        "answer": "[autopilot assumption] No additional input from the requester: decide from the work item request",
        "comment": "Autopilot (Autonomous mode, enabled by user:ann): option \"retry\" chosen", "by": "autopilot:user:ann"}}})
    done = Orchestrator(runner, TENANT, next_token=10).drive(view)
    goal = env.harness.started("T-01-dev")[1].contract.goal
    assert done.status == "completed" and "autopilot" not in goal.lower() and "Repair guidance" not in goal


def test_answer_wins_over_a_lease_revoked_during_the_wait(env: Env) -> None:
    env.harness.script["T-01-dev"] = [hpb.OUTCOME_ESCALATED]
    plan, acs = plan_for(T1_REQUEST, RiskTier.T1)
    runner = env.runner()
    view = runner.resume(TENANT, runner.start(_req(plan, acs)).thread_id, _lease("T-01-dev", 1))
    view = runner.resume(TENANT, view.thread_id, {"revoked": {"T-01-dev": "lease_expired"},
                                                  "answers": {"T-01-dev": {"decision": "cancel", "by": "user:lead"}}})
    assert view.status == "cancelled"


def test_completed_nodes_report_their_head_commit(env: Env) -> None:
    env.harness.heads["T-01-dev"] = "sha-dev"
    plan, acs = plan_for(T1_REQUEST, RiskTier.T1)
    runner = env.runner()
    done = Orchestrator(runner, TENANT).drive(runner.start(_req(plan, acs)))
    assert done.status == "completed" and done.node("T-01-dev").head_commit == "sha-dev"


def test_stale_fencing_token_or_unavailable_harness_requests_a_new_lease() -> None:
    import grpc

    from msn_ai.agents.graph import _needs_new_lease

    class _Rpc(grpc.RpcError):
        def __init__(self, code: grpc.StatusCode, details: str) -> None:
            self._c, self._d = code, details

        def code(self) -> grpc.StatusCode:
            return self._c

        def details(self) -> str:
            return self._d

    assert _needs_new_lease(_Rpc(grpc.StatusCode.ABORTED, "STALE_FENCING_TOKEN: resume requires a fencing token greater than 141"))
    assert _needs_new_lease(_Rpc(grpc.StatusCode.UNAVAILABLE, "connection refused"))
    assert not _needs_new_lease(_Rpc(grpc.StatusCode.INVALID_ARGUMENT, "bad contract"))
    assert not _needs_new_lease(ValueError("boom"))


def test_harness_restart_requests_a_new_lease_instead_of_failing_the_graph(env: Env) -> None:
    env.harness.unavailable_once.add("T-02-dev")
    plan, acs = plan_for(T2_REQUEST, RiskTier.T2)
    runner = env.runner()
    done = Orchestrator(runner, TENANT).drive(runner.start(_req(plan, acs)))
    assert done.status == "completed", done  # recovered under a fresh lease, no graph failure / escalation
    assert len(env.harness.distinct_attempts("T-02-dev")) == 1  # same idempotency key ⇒ same harness session
