"""End-to-end traceability: platform projection (backlog, typed requirements, design, tests, releases, incidents,
feedback) + the project / epic / story chain query with gaps."""
from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING, Any

import grpc
import pytest
from google.protobuf import json_format, struct_pb2
from msn.ai.v1 import ai_pb2
from msn.common.v1 import common_pb2 as cpb
from msn.harness.v1 import harness_pb2 as hpb

from msn_ai.core.vocabulary import ROLE_TO_PB, AgentRole
from msn_ai.knowledge.execution import ExecutionRecorder
from msn_ai.knowledge.grpc_service import KnowledgeDeps, KnowledgeServicer
from msn_ai.knowledge.model import KgError
from msn_ai.knowledge.rag.embedder import HashingEmbedder
from msn_ai.knowledge.rag.index import CodeSearchIndex
from msn_ai.knowledge.service import KnowledgeService

if TYPE_CHECKING:  # annotations only; a plain `from conftest import` resolves to whichever conftest
    from conftest import KgEnv  # is first on sys.path (tests/learning has one too)


def _svc(env: KgEnv) -> KnowledgeService:
    return KnowledgeService(env.kg, CodeSearchIndex(HashingEmbedder(64)))


def r(kind: str, ref: str) -> dict[str, Any]:
    return {"kind": kind, "identity": {"ref": ref}}


def req(spec: str, rid: str) -> dict[str, Any]:
    return {"kind": "requirement", "identity": {"specId": spec, "acId": rid}}


def wi(ref: str, level: str, title: str, status: str = "intake", tier: str = "T2", state: str = "open") -> dict[str, Any]:
    return {**r("work_item", ref), "state": state,
            "props": {"title": title, "level": level, "status": status, "riskTier": tier, "kind": "feature"}}


def _backlog(k: KnowledgeService, t: str) -> None:
    k.record_projection(t, {"mode": "projection", "project_id": "p1", "nodes": [
        {**r("project", "p1"), "props": {"name": "Shop"}},
        wi("E1", "epic", "Checkout"), wi("F1", "feature", "Payments"),
        wi("S1", "story", "Pay by card", status="in_progress", state="in_progress"),
        wi("S2", "story", "Refunds", tier="T1"),
    ], "edges": [
        {"from": r("project", "p1"), "to": r("work_item", "E1"), "rel": "CONTAINS"},
        {"from": r("work_item", "E1"), "to": r("work_item", "F1"), "rel": "CONTAINS"},
        {"from": r("work_item", "F1"), "to": r("work_item", "S1"), "rel": "CONTAINS"},
        {"from": r("work_item", "F1"), "to": r("work_item", "S2"), "rel": "CONTAINS"},
        {"from": r("work_item", "S2"), "to": r("work_item", "S1"), "rel": "DEPENDS_ON"},
    ]})


def _spec(k: KnowledgeService, t: str, state: str = "approved") -> None:
    k.record_projection(t, {"mode": "projection", "project_id": "p1", "nodes": [
        {"kind": "spec", "identity": {"specId": "spec_1", "version": 1}},
        {**req("spec_1", "FR-1"), "state": state, "props": {"type": "functional", "reqId": "FR-1",
                                                           "text": "card payments", "acceptanceRefs": ["AC-1"]}},
        {**req("spec_1", "NFR-1"), "state": state, "props": {"type": "non_functional", "reqId": "NFR-1",
                                                            "text": "p95 < 300ms"}},
        {**req("spec_1", "AC-1"), "state": state, "props": {"statement": "card is charged"}},
    ], "edges": [
        {"from": {"kind": "spec", "identity": {"specId": "spec_1", "version": 1}}, "to": r("work_item", "S1"),
         "rel": "DERIVED_FROM"},
        {"from": req("spec_1", "AC-1"), "to": req("spec_1", "FR-1"), "rel": "SATISFIES"},
    ], "anchors": [
        {"evidence": r("work_item", "S1"), "knowledge": req("spec_1", x), "relation": "implements"}
        for x in ("FR-1", "NFR-1", "AC-1")
    ]})


def _contract(t: str, task: str, role: AgentRole) -> Any:
    return cpb.TaskContract(
        task_id=task, work_item_id="S1", goal=f"{task} goal", role=ROLE_TO_PB[role], spec_id="spec_1", spec_version=1,
        repo_ref="https://github.com/acme/shop.git", scope=cpb.TenantScope(tenant_id=t, project_id="p1"),
        acceptance=[cpb.AcceptanceCriterion(ac_id="AC-1", statement="card is charged")])


def test_backlog_hierarchy_and_gaps_before_execution(make_env: Callable[[], KgEnv]) -> None:
    env = make_env()
    k, t = _svc(env), env.tenant
    _backlog(k, t)
    out = k.end_to_end_traceability(t, "project", "project:p1")
    assert out["root"]["kind"] == "project" and out["root"]["title"] == "Shop"
    assert [(i["level"], i["workItemId"]) for i in out["items"]] == [
        ("epic", "E1"), ("feature", "F1"), ("story", "S1"), ("story", "S2")]
    s2 = next(i for i in out["items"] if i["workItemId"] == "S2")
    assert s2["parentId"] == "F1" and s2["dependsOn"] == ["S1"]
    codes = {(g["code"], g["workItemId"]) for g in out["gaps"]}
    assert ("story_without_requirements", "S1") in codes
    assert ("story_without_design", "S1") in codes  # T2
    assert ("story_without_design", "S2") not in codes  # T1
    assert ("story_without_tasks", "S1") in codes  # in progress, nothing recorded
    # an epic root covers only its own subtree
    sub = k.end_to_end_traceability(t, "work_item", "work_item:F1")
    assert {i["workItemId"] for i in sub["items"]} == {"F1", "S1", "S2"}


def test_full_chain_requirement_to_feedback(make_env: Callable[[], KgEnv]) -> None:
    env = make_env()
    k, t = _svc(env), env.tenant
    _backlog(k, t)
    _spec(k, t)
    rec = ExecutionRecorder(k)
    # architect design → developer code → QA/verifier tests (harness execution recorder, unchanged)
    k.record_projection(t, {"mode": "projection", "project_id": "p1", "nodes": [
        {**r("task", "T-arch"), "state": "completed", "props": {"role": "architect", "title": "design", "status": "completed"}},
        {**r("design", "ev_design"), "props": {"schema": "design-note@1", "role": "architect", "taskId": "T-arch",
                                                "evidenceId": "ev_design"}},
    ], "edges": [
        {"from": r("work_item", "S1"), "to": r("task", "T-arch"), "rel": "SPAWNS"},
        {"from": r("task", "T-arch"), "to": r("design", "ev_design"), "rel": "YIELDS"},
        {"from": r("design", "ev_design"), "to": r("work_item", "S1"), "rel": "DERIVED_FROM"},
    ]})
    rec.record_outcome(t, _contract(t, "T-dev", AgentRole.DEVELOPER), "hs_dev",
                       hpb.TaskOutcome(outcome=hpb.OUTCOME_READY_FOR_VERIFICATION, evidence_ids=["ev_a"],
                                       head_commit="ABC123", diff_ref="diff://1"))
    # a unit test result bound to AC-1 (projected from evidence.created / evidence.bound)
    k.record_projection(t, {"mode": "projection", "project_id": "p1", "nodes": [
        {**r("test_run", "ev_test"), "state": "passed", "props": {"method": "unit_test", "taskId": "T-dev"}},
    ], "edges": [{"from": r("task", "T-dev"), "to": r("test_run", "ev_test"), "rel": "YIELDS"}],
        "anchors": [{"evidence": r("test_run", "ev_test"), "knowledge": req("spec_1", "AC-1"), "relation": "tests"}]})
    # merged PR, release, incident, bug filed from it
    k.record_projection(t, {"mode": "projection", "project_id": "p1", "nodes": [
        {"kind": "code_change", "identity": {"repo": "github.com/acme/shop", "sha": "def456"},
         "props": {"prUrl": "https://github.com/acme/shop/pull/7", "prNumber": 7}, "state": "merged"},
        {"kind": "release", "identity": {"name": "p1", "version": "1.0.0"}, "state": "deployed",
         "props": {"releaseId": "rel_1", "title": "R1", "status": "released", "environment": "prod"}},
        {"kind": "environment", "identity": {"name": "p1/prod"}},
        {**r("incident", "inc_1"), "state": "open", "props": {"title": "5xx", "severity": "sev2", "status": "open"}},
        wi("B1", "story", "Fix 5xx", tier="T1"),
    ], "edges": [
        {"from": r("work_item", "S1"), "to": {"kind": "code_change", "identity": {"repo": "github.com/acme/shop", "sha": "def456"}}, "rel": "YIELDS"},
        {"from": r("work_item", "S1"), "to": {"kind": "release", "identity": {"name": "p1", "version": "1.0.0"}}, "rel": "SHIPPED_IN"},
        {"from": r("incident", "inc_1"), "to": {"kind": "release", "identity": {"name": "p1", "version": "1.0.0"}}, "rel": "AFFECTS"},
        {"from": r("work_item", "B1"), "to": r("incident", "inc_1"), "rel": "DERIVED_FROM"},
        {"from": r("project", "p1"), "to": r("work_item", "B1"), "rel": "CONTAINS"},
    ], "anchors": [
        {"evidence": {"kind": "release", "identity": {"name": "p1", "version": "1.0.0"}},
         "knowledge": {"kind": "environment", "identity": {"name": "p1/prod"}}, "relation": "deploys"},
        {"evidence": r("incident", "inc_1"), "knowledge": {"kind": "environment", "identity": {"name": "p1/prod"}},
         "relation": "affects"},
    ]})

    out = k.end_to_end_traceability(t, "work_item", "work_item:S1")
    (s1,) = out["items"]
    by = {x["reqId"]: x for x in s1["requirements"]}
    assert set(by) == {"FR-1", "NFR-1", "AC-1"}
    assert by["AC-1"]["tested"] and by["AC-1"]["tests"][0]["kind"] == "test_run"
    assert by["AC-1"]["implementedBy"] == ["T-dev"]
    assert by["FR-1"]["tested"] and by["FR-1"]["acceptance"] == ["AC-1"] and by["FR-1"]["type"] == "functional"
    assert not by["NFR-1"]["tested"]
    assert [d["schema"] for d in s1["designs"]] == ["design-note@1"]
    tasks = {x["taskId"]: x for x in s1["tasks"]}
    assert tasks["T-dev"]["agentRuns"][0]["state"] == "succeeded"
    assert tasks["T-dev"]["codeChanges"][0]["sha"].lower() == "abc123"
    assert tasks["T-dev"]["testRuns"] == [{"ref": "ev_test", "method": "unit_test", "state": "passed"}]
    assert s1["codeChanges"][0]["prUrl"].endswith("/pull/7")
    (rel,) = s1["releases"]
    assert rel["releaseId"] == "rel_1" and rel["state"] == "deployed"
    assert rel["incidents"][0]["feedback"][0]["workItemId"] == "B1"
    codes = {g["code"] for g in out["gaps"]}
    assert "story_without_design" not in codes and "story_without_requirements" not in codes
    assert {(g["code"], g["ref"]) for g in out["gaps"] if g["code"] == "requirement_without_test"} == {
        ("requirement_without_test", "NFR-1")}
    assert "requirement_without_acceptance" in codes  # NFR-1 has no AC
    assert "incident_without_feedback" not in codes
    assert out["summary"]["requirements"] == 3 and out["summary"]["requirementsTested"] == 2
    assert out["summary"]["feedbackItems"] == 1

    # project view also reaches the feedback item through the project root
    proj = k.end_to_end_traceability(t, "project", "project:p1")
    assert "B1" in {i["workItemId"] for i in proj["items"]}


def test_projection_is_idempotent_tolerant_and_retains(make_env: Callable[[], KgEnv]) -> None:
    env = make_env()
    k, t = _svc(env), env.tenant
    _backlog(k, t)
    _backlog(k, t)  # replay
    out = k.end_to_end_traceability(t, "project", "project:p1")
    assert len(out["items"]) == 4
    # done → open is illegal in the KG state machine: the state is kept, the raw status still lands in props
    k.record_projection(t, {"mode": "projection", "nodes": [wi("S2", "story", "Refunds", status="done", state="in_progress")]})
    k.record_projection(t, {"mode": "projection", "nodes": [wi("S2", "story", "Refunds", status="done", state="done")]})
    c = k.record_projection(t, {"mode": "projection", "nodes": [wi("S2", "story", "Refunds", status="intake", state="open")]})
    assert c["stale_states"] == 1
    n = env.kg.find_by_key(t, "work_item", "work_item:S2")
    assert n is not None and n.state == "done" and n.props["status"] == "intake"
    # dependency removed: `retain` expires the edge that is no longer in the batch
    env.clock.advance(5)
    c = k.record_projection(t, {"mode": "projection", "edges": [],
                                "retain": [{"node": r("work_item", "S2"), "rel": "DEPENDS_ON", "direction": "out"}]})
    assert c["expired"] == 1
    s2 = next(i for i in k.end_to_end_traceability(t, "project", "project:p1")["items"] if i["workItemId"] == "S2")
    assert s2["dependsOn"] == []
    # a projection may create typed requirements / environments, never other engineering kinds
    with pytest.raises(KgError):
        k.record_projection(t, {"mode": "projection", "nodes": [{"kind": "adr", "identity": {"id": "7"}}]})
    # CONTAINS across graphs stays forbidden
    with pytest.raises(KgError):
        k.record_projection(t, {"mode": "projection", "edges": [
            {"from": r("work_item", "S1"), "to": {"kind": "environment", "identity": {"name": "x"}}, "rel": "CONTAINS"}]})


class _Ctx:
    def abort(self, code: grpc.StatusCode, msg: str) -> None:
        raise RuntimeError(f"{code}: {msg}")

    def set_trailing_metadata(self, md: Any) -> None:  # pragma: no cover - unused
        pass


def test_grpc_projection_and_end_to_end_trace(make_env: Callable[[], KgEnv]) -> None:
    env = make_env()
    servicer = KnowledgeServicer(KnowledgeDeps(_svc(env)))
    t = env.tenant
    payload = struct_pb2.Struct()
    json_format.ParseDict({"scope": {"tenant_id": t, "project_id": "p1"}, "mode": "projection", "nodes": [
        {**r("project", "p1"), "props": {"name": "Shop"}}, wi("S9", "story", "Search")],
        "edges": [{"from": r("project", "p1"), "to": r("work_item", "S9"), "rel": "CONTAINS"}]}, payload)
    res = servicer.RecordExecution(payload, _Ctx())
    assert res.code == cpb.ERROR_CODE_UNSPECIFIED and "nodes=2" in res.message
    out = servicer.Traceability(ai_pb2.TraceRequest(scope=cpb.TenantScope(tenant_id=t), node_kind="project",
                                                    identity_key="project:p1"), _Ctx())
    d = json_format.MessageToDict(out)
    assert d["items"][0]["workItemId"] == "S9" and d["summary"]["workItems"] == 1
    with pytest.raises(RuntimeError, match="NOT_FOUND"):
        servicer.Traceability(ai_pb2.TraceRequest(scope=cpb.TenantScope(tenant_id=t), node_kind="work_item",
                                                  identity_key="work_item:nope"), _Ctx())
