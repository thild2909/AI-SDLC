"""Derived views computed by code: plan DAG, KG lifecycle states, STRIDE threat model, declared↔extracted drift."""
from __future__ import annotations

import pytest
from msn_ai.architecture.model import DiagramModel
from msn_ai.architecture.views import drift, plan_view, state_view, summarize, threat_model
from msn_ai.core.vocabulary import AgentRole, RiskTier
from msn_ai.product.models import PlannedTask, TaskBudget, WorkPlan


def _t(i: str, role: AgentRole = AgentRole.DEVELOPER, deps: list[str] | None = None) -> PlannedTask:
    return PlannedTask(id=i, role=role, title=f"task {i}", depends_on=deps or [], acceptance_refs=["AC-1"],
                       budget=TaskBudget(tokens=1, usd=0, wall_clock_sec=1, tool_calls=1))


def test_plan_view_lanes_and_edges() -> None:
    plan = WorkPlan(tasks=[_t("arch", AgentRole.ARCHITECT), _t("dev-a", deps=["arch"]), _t("dev-b", deps=["arch"]),
                           _t("verify", AgentRole.VERIFIER, deps=["dev-a", "dev-b"])], risk_tier=RiskTier.T2)
    m = plan_view(plan)
    assert m.startswith("flowchart LR") and m.count("subgraph") == 3  # arch | dev-a ‖ dev-b | verify
    lane2 = m.split('subgraph L1["lane 2"]')[1].split("end")[0]
    assert "dev-a" in lane2 and "dev-b" in lane2
    assert m.count("-->") == 4 and "{{" in m  # verifier shape


def test_state_view_from_kg_state_machine() -> None:
    s = state_view("requirement")
    assert s.startswith("stateDiagram-v2") and '"approved"' in s and "[*] --> s0" in s
    assert "s3 --> [*]" in s  # withdrawn is terminal
    with pytest.raises(ValueError):
        state_view("module")


def _model() -> DiagramModel:
    return DiagramModel.model_validate({
        "nodes": [{"id": "user", "label": "Customer", "type": "person"},
                  {"id": "web", "label": "Console", "type": "container", "group": "dmz"},
                  {"id": "api", "label": "Platform API", "type": "container", "group": "core"},
                  {"id": "db", "label": "Postgres", "type": "database", "group": "core"},
                  {"id": "x", "label": "Unplaced worker", "type": "container"}],
        "edges": [{"id": "e1", "from": "user", "to": "web", "label": "https"},
                  {"id": "e2", "from": "web", "to": "api", "type": "http"},
                  {"id": "e3", "from": "api", "to": "db", "type": "writes"},
                  {"id": "e4", "from": "x", "to": "api", "type": "grpc"}]})


def test_threat_model_stride_per_interaction() -> None:
    tm = threat_model(_model())
    assert tm.boundaries == ["core", "dmz", "external"]
    e1 = {t.category: t for t in tm.threats if t.edge_id == "e1"}
    assert len(e1) == 6 and e1["spoofing"].severity == "high" and "authenticate" in e1["spoofing"].control
    e3 = {t.category for t in tm.threats if t.edge_id == "e3"}
    assert e3 == {"tampering", "information_disclosure", "repudiation"}  # same boundary, datastore write
    assert tm.uncovered_edges == ["e4"]  # an unplaced node is reported, never silently trusted
    assert "trust boundary: core" in tm.mermaid and "⚠" in tm.mermaid


def test_drift_reports_measured_actionable_findings() -> None:
    declared = DiagramModel.model_validate({
        "nodes": [{"id": "a", "label": "Platform", "type": "container"}, {"id": "b", "label": "Guard", "type": "container"},
                  {"id": "c", "label": "Legacy cron", "type": "container"}],
        "edges": [{"id": "1", "from": "a", "to": "b"}, {"id": "2", "from": "a", "to": "c"}]})
    actual = DiagramModel.model_validate({
        "nodes": [{"id": "svc:platform", "label": "platform", "type": "container"},
                  {"id": "svc:guard", "label": "GUARD", "type": "container"},
                  {"id": "svc:ai", "label": "AI", "type": "container"}],
        "edges": [{"id": "x1", "from": "svc:platform", "to": "svc:guard"},
                  {"id": "x2", "from": "svc:platform", "to": "svc:ai"}]})
    r = drift(declared, actual)
    assert summarize(r.findings) == {"undeclared_node": 1, "missing_node": 1}
    assert not r.in_sync and 0 < r.drift_ratio < 1
    assert any("add it" in f.message for f in r.findings if f.kind == "undeclared_node")
    assert drift(actual, actual).in_sync


def test_http_views_and_existing_system(monkeypatch: pytest.MonkeyPatch) -> None:
    from pathlib import Path
    from types import SimpleNamespace

    from fastapi.testclient import TestClient
    from msn_ai.http_api import create_app
    from msn_ai.knowledge.graph import KnowledgeGraph
    from msn_ai.knowledge.memory_store import InMemoryKgStore
    from msn_ai.knowledge.rag.embedder import HashingEmbedder
    from msn_ai.knowledge.rag.index import CodeSearchIndex
    from msn_ai.knowledge.service import KnowledgeService

    monkeypatch.setenv("MSN_ENV", "test")
    monkeypatch.setenv("MSN_AUTH_DEV_TOKENS", "lead=t1:lead:lead,viewer=t1:v:viewer")
    ks = KnowledgeService(KnowledgeGraph(InMemoryKgStore()), CodeSearchIndex(HashingEmbedder(64)))
    ks.index_repository("t1", "github.com/acme/ts-app", str(Path(__file__).parents[1] / "knowledge" / "fixtures" / "ts-app"))
    c = TestClient(create_app(SimpleNamespace(memory_manager=None, knowledge=SimpleNamespace(service=ks))))
    h = {"authorization": "Bearer lead"}
    tm = c.post("/v1/architecture/views:threatModel", json={"model": _model().to_wire()}, headers=h)
    assert tm.status_code == 200 and tm.json()["uncoveredEdges"] == ["e4"] and tm.json()["threats"]
    assert c.post("/v1/architecture/views:threatModel", json={"model": {"nodes": [], "edges": [
        {"id": "e", "from": "a", "to": "b"}]}}, headers=h).status_code == 400
    m = _model().to_wire()
    d = c.post("/v1/architecture/views:drift", json={"declared": m, "actual": m}, headers=h)
    assert d.status_code == 200 and d.json()["inSync"] is True
    assert c.get("/v1/architecture/views/states/task", headers=h).json()["mermaid"].startswith("stateDiagram-v2")
    assert c.get("/v1/architecture/views/states/module", headers=h).status_code == 404
    es = c.get("/v1/knowledge/existing-system", params={"repo": "github.com/acme/ts-app"}, headers=h)
    assert es.status_code == 200 and es.json()["repository"] == "github.com/acme/ts-app"
    assert c.get("/v1/knowledge/existing-system", params={"repo": "x/none"}, headers=h).status_code == 404
    assert c.get("/v1/architecture/views/states/task", headers={"authorization": "Bearer viewer"}).status_code == 403
