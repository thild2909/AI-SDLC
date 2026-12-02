"""Two-graph recording: execution (what agents did) anchored to knowledge (requirements of the approved spec)."""
from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING, Any

from msn.common.v1 import common_pb2 as cpb
from msn.harness.v1 import harness_pb2 as hpb

from msn_ai.core.vocabulary import ROLE_TO_PB, AgentRole
from msn_ai.knowledge.execution import ExecutionRecorder
from msn_ai.knowledge.rag.embedder import HashingEmbedder
from msn_ai.knowledge.rag.index import CodeSearchIndex
from msn_ai.knowledge.service import KnowledgeService

if TYPE_CHECKING:  # annotations only; a plain `from conftest import` resolves to whichever conftest
    from conftest import KgEnv  # is first on sys.path (tests/learning has one too)


def _svc(env: KgEnv) -> KnowledgeService:
    return KnowledgeService(env.kg, CodeSearchIndex(HashingEmbedder(64)))


def _contract(tenant: str, task: str, role: AgentRole, acs: tuple[str, ...] = ("AC-1", "AC-2")) -> Any:
    return cpb.TaskContract(
        task_id=task, work_item_id="wi_1", goal=f"{task} goal", role=ROLE_TO_PB[role], spec_id="spec_1",
        spec_version=2, repo_ref="https://github.com/acme/shop.git",
        scope=cpb.TenantScope(tenant_id=tenant, project_id="p1"),
        acceptance=[cpb.AcceptanceCriterion(ac_id=a, statement=f"{a} statement holds") for a in acs])


def _outcome(o: int, sha: str = "", reason: str = "") -> Any:
    return hpb.TaskOutcome(outcome=o, evidence_ids=["ev_a"], head_commit=sha, diff_ref="diff://1", reason=reason)


def test_outcome_is_anchored_to_requirements_and_traceable(make_env: Callable[[], KgEnv]) -> None:
    env = make_env()
    k, t = _svc(env), env.tenant
    rec = ExecutionRecorder(k)
    counts = rec.record_outcome(t, _contract(t, "T-dev", AgentRole.DEVELOPER), "hs_dev",
                                _outcome(hpb.OUTCOME_READY_FOR_VERIFICATION, sha="ABC123"))
    assert counts["anchors"] == 2
    req = env.kg.find_by_key(t, "requirement", "req:spec_1|AC-1")
    assert req is not None and req.state == "approved" and req.props["statement"] == "AC-1 statement holds"
    run = env.kg.find_by_key(t, "agent_run", "agent_run:hs_dev")
    assert run is not None and run.state == "succeeded" and run.props["role"] == "developer"
    anchors = env.store.list_anchors(t, knowledge_node_ids=[req.node_id])
    assert [a.relation.value for a in anchors] == ["implements"]

    report = k.requirement_traceability(t, "spec_1", "AC-1")
    assert [n.identity_key for n in report.tasks] == ["task:T-dev"]
    assert [n.identity_key for n in report.agent_runs] == ["agent_run:hs_dev"]
    assert [n.identity_key for n in report.code_changes] == ["github.com/acme/shop@abc123"]
    assert "evidence:ev_a" in {n.identity_key for n in report.evidence_by_kind[next(
        kk for kk in report.evidence_by_kind if kk.value == "evidence")]}
    assert any(n.kind.value == "spec" for nodes in report.evidence_by_kind.values() for n in nodes)

    # idempotent: re-recording the same outcome does not duplicate nodes or regress state
    rec.record_outcome(t, _contract(t, "T-dev", AgentRole.DEVELOPER), "hs_dev",
                       _outcome(hpb.OUTCOME_READY_FOR_VERIFICATION, sha="ABC123"))
    assert len(k.requirement_traceability(t, "spec_1", "AC-1").tasks) == 1


def test_failed_run_records_a_failure_node(make_env: Callable[[], KgEnv]) -> None:
    env = make_env()
    k, t = _svc(env), env.tenant
    ExecutionRecorder(k).record_outcome(t, _contract(t, "T-x", AgentRole.ARCHITECT), "hs_x",
                                        _outcome(hpb.OUTCOME_FAILED, reason="checks failed"))
    run = env.kg.find_by_key(t, "agent_run", "agent_run:hs_x")
    assert run is not None and run.state == "failed"
    fail = env.kg.find_by_key(t, "failure", "failure:run:hs_x")
    assert fail is not None and fail.props["reason"] == "checks failed"
    req = env.kg.find_by_key(t, "requirement", "req:spec_1|AC-1")
    assert req is not None
    assert [a.relation.value for a in env.store.list_anchors(t, knowledge_node_ids=[req.node_id])] == ["references"]


def test_only_an_independent_verifier_pass_satisfies_requirements(make_env: Callable[[], KgEnv]) -> None:
    env = make_env()
    k, t = _svc(env), env.tenant
    rec = ExecutionRecorder(k)
    rec.record_outcome(t, _contract(t, "T-dev", AgentRole.DEVELOPER), "hs_dev",
                       _outcome(hpb.OUTCOME_READY_FOR_VERIFICATION))
    # the builder's own passed verdict is evidence, not satisfaction
    rec.record_verdict(t, project_id="p1", task_id="T-dev", role=AgentRole.DEVELOPER, session_id="hs_dev", attempt=1,
                       verdict="passed", spec_id="spec_1", acceptance_refs=["AC-1", "AC-2"])
    assert env.kg.find_by_key(t, "requirement", "req:spec_1|AC-1").state == "approved"  # type: ignore[union-attr]

    rec.record_outcome(t, _contract(t, "T-ver", AgentRole.VERIFIER, ("AC-1",)), "hs_ver",
                       _outcome(hpb.OUTCOME_READY_FOR_VERIFICATION))
    first = rec.record_verdict(t, project_id="p1", task_id="T-ver", role=AgentRole.VERIFIER, session_id="hs_ver",
                               attempt=1, verdict="needs_fix", spec_id="spec_1", acceptance_refs=["AC-1"],
                               failures=["AC-1 proof P1 < P2"])
    assert "satisfied" not in first
    assert env.kg.find_by_key(t, "failure", "failure:verdict:T-ver:1").props["failures"] == ["AC-1 proof P1 < P2"]  # type: ignore[union-attr]
    second = rec.record_verdict(t, project_id="p1", task_id="T-ver", role=AgentRole.VERIFIER, session_id="hs_ver",
                                attempt=2, verdict="passed", spec_id="spec_1", acceptance_refs=["AC-1"])
    assert second["satisfied"] == 1
    assert env.kg.find_by_key(t, "requirement", "req:spec_1|AC-1").state == "satisfied"  # type: ignore[union-attr]
    assert env.kg.find_by_key(t, "requirement", "req:spec_1|AC-2").state == "approved"  # type: ignore[union-attr]
    # re-recording the approved spec never downgrades a satisfied requirement
    k.record_requirements(t, "p1", "spec_1", [{"ac_id": "AC-1", "statement": "AC-1 statement holds"}])
    assert env.kg.find_by_key(t, "requirement", "req:spec_1|AC-1").state == "satisfied"  # type: ignore[union-attr]
