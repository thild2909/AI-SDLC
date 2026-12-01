"""Process wiring: one shared Decision Plane, Loop C admin API + events, memory sweeper (offline)."""
from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

import pytest
from fastapi.testclient import TestClient
from langgraph.checkpoint.memory import InMemorySaver
from test_server_main import _FakeHarness

from msn_ai.core.events import DomainEvent, InMemoryEventSink, LoggingEventSink, default_event_sink, emit_safely
from msn_ai.core.settings import Settings
from msn_ai.decision import ClosedQuestion, InMemoryJudgmentStore, PgJudgmentStore
from msn_ai.evaluation.admin import LoopCAdmin, OwnerMap, UnconfiguredHeldoutEvaluator, build_loop_c, owners_from_env
from msn_ai.evaluation.loop_c import CandidateState, EvaluationResult, InMemoryLoopCStore, LoopCRefused
from msn_ai.knowledge.memory_store import InMemoryKgStore
from msn_ai.memory.store.memory_store import InMemoryMemoryStore
from msn_ai.server_main import build_deps, decision_plane, start_memory_sweeper


class _Judge:
    model_id = "fake"

    def answer(self, point_id: str, questions: Sequence[ClosedQuestion], context: str) -> Mapping[str, object]:
        return {q.id: (q.options[0] if q.type == "enum" else q.min if q.type == "scale" else False) for q in questions}


@pytest.fixture()
def deps(monkeypatch: pytest.MonkeyPatch) -> Any:
    monkeypatch.setenv("MSN_AUTH_DEV_TOKENS", "adm=acme:ann:admin,own=acme:olga:owner,mem=acme:max:member,"
                                              "oth=globex:gus:admin")
    monkeypatch.setenv("MSN_EMBEDDING_MODE", "hashing")
    return build_deps(Settings(llm_mode="fake"), kg_store=InMemoryKgStore(), memory_store=InMemoryMemoryStore(),
                      harness=_FakeHarness(), checkpointer=InMemorySaver())


def test_one_decision_plane_is_shared_by_product_and_agents(deps: Any) -> None:
    from msn_ai.agents.service import build_runner
    from msn_ai.product.service import build_engine

    plane = deps.decision_plane
    assert plane is not None and isinstance(plane.store, InMemoryJudgmentStore)
    assert {plane.mode(p) for p in plane.points()} == {"off"}  # fake mode: no model ⇒ off
    assert {"risk_tier", "model_tier", "needs_human", "ambiguity_threshold", "intent"} <= set(plane.points())
    assert build_engine(deps).plane is plane
    assert build_runner(deps).deps.plane is plane
    assert isinstance(deps.event_sink, LoggingEventSink) and deps.loop_c_admin is not None


def test_decision_plane_postgres_store_model_and_modes_from_settings() -> None:
    s = Settings(llm_mode="fake", decision_modes="risk_tier=active,intent=off")
    p = decision_plane(s, postgres=True, model=_Judge())
    assert isinstance(p.store, PgJudgmentStore)
    assert p.mode("risk_tier") == "active" and p.mode("intent") == "off" and p.mode("model_tier") == "shadow"
    assert isinstance(decision_plane(Settings(llm_mode="fake", decision_store="memory"), postgres=True).store,
                      InMemoryJudgmentStore)
    gw = decision_plane(Settings(llm_mode="gateway"), postgres=False)
    assert gw.mode("needs_human") == "shadow"  # a gateway model exists ⇒ shadow by default (no call at build time)


def test_memory_sweeper_disabled_in_tests_and_by_interval(deps: Any) -> None:
    assert start_memory_sweeper(Settings(env="test"), deps) is None
    assert start_memory_sweeper(Settings(memory_sweep_interval_sec=0), deps) is None
    sw = start_memory_sweeper(Settings(env="local", memory_sweep_interval_sec=3600), deps)
    assert sw is not None
    sw.stop()


def test_event_sinks() -> None:
    sink = InMemoryEventSink()
    assert emit_safely(sink, DomainEvent("skill.adopted", "t1", "user:a")) and sink.events[0].tenant_id == "t1"

    class Down:
        def emit(self, e: DomainEvent) -> None:
            raise ConnectionError("platform unavailable")

    assert emit_safely(Down(), DomainEvent("skill.adopted", "t1", "user:a")) is False  # never raises
    assert isinstance(default_event_sink(Settings(llm_mode="fake")), LoggingEventSink)


def test_owner_map() -> None:
    m = OwnerMap({"skill:*": {"user:a"}, "prompt.x": {"user:b"}})
    assert "user:a" in m.get("skill:tdd") and "user:b" not in m.get("skill:tdd")
    assert "user:b" in m.get("prompt.x") and m.get("router") == set()
    assert "anyone" in owners_from_env("").get("skill:tdd")
    assert "user:c" in owners_from_env('{"*": ["user:c"]}').get("x")
    with pytest.raises(LoopCRefused):
        UnconfiguredHeldoutEvaluator().evaluate(None)  # type: ignore[arg-type]


def _evaluated_candidate(admin: LoopCAdmin, tenant: str = "acme") -> str:
    loop = admin.loop
    c = loop.propose(tenant, "skill", "skill:tdd", {"skill_id": "tdd", "version": "2"}, proposed_by="agent:curator",
                     source_tenants=[tenant])
    passed = EvaluationResult(passed=True, baseline_report_id="b", candidate_report_id="c", verified_baseline=0.5,
                              verified_candidate=0.7, uplift=0.2, gate_exit_code=0)
    loop.store.save(c.model_copy(update={"state": CandidateState.EVALUATED, "evaluation": passed}))
    return c.candidate_id


def test_loop_c_admin_api_status_adopt_rollback_with_events(deps: Any) -> None:
    from msn_ai.http_api import create_app

    sink = InMemoryEventSink()
    deps.loop_c_admin = LoopCAdmin(build_loop_c(deps.settings, store=InMemoryLoopCStore()), sink)
    cid = _evaluated_candidate(deps.loop_c_admin)
    pending = deps.loop_c_admin.loop.propose("acme", "skill", "skill:review", {"skill_id": "review", "version": "1"},
                                             proposed_by="agent:curator", source_tenants=["acme"])
    c = TestClient(create_app(deps))
    h = {"authorization": "Bearer adm"}

    assert c.get("/v1/loop-c/candidates", headers={"authorization": "Bearer mem"}).status_code == 403
    items = c.get("/v1/loop-c/candidates", headers=h).json()["items"]
    assert {i["candidate_id"] for i in items} == {cid, pending.candidate_id} and items[0]["active_version"] == 0
    assert c.get(f"/v1/loop-c/candidates/{cid}", headers={"authorization": "Bearer oth"}).status_code == 404  # tenant
    # no shortcut: a candidate without a held-out pass + approval is refused
    assert c.post(f"/v1/loop-c/candidates/{pending.candidate_id}:adopt", headers=h).status_code == 409
    assert c.post(f"/v1/loop-c/candidates/{cid}:adopt", headers=h).status_code == 409  # evaluated, not approved
    assert c.post(f"/v1/loop-c/candidates/{cid}:approve", headers={"authorization": "Bearer own"},
                  json={"approved": True, "note": "uplift ok"}).status_code == 200
    a = c.post(f"/v1/loop-c/candidates/{cid}:adopt", headers=h)
    assert a.status_code == 200 and a.json()["version"] == 1
    assert [e.event_type for e in sink.events] == ["skill.adopted"]
    ev = sink.events[0]
    assert ev.tenant_id == "acme" and ev.payload["skill_id"] == "tdd" and ev.payload["version"] == 1
    detail = c.get(f"/v1/loop-c/candidates/{cid}", headers=h).json()
    assert detail["state"] == "adopted" and detail["active_version"] == 1 and detail["audit"]
    rb = c.post("/v1/loop-c/rollback", headers=h, json={"target": "skill:tdd"})
    assert rb.status_code == 200 and rb.json()["active_version"] == 0
    assert [e.event_type for e in sink.events] == ["skill.adopted", "skill.rolled_back"]
    assert c.post("/v1/loop-c/rollback", headers=h, json={"target": "skill:tdd"}).status_code == 409
