"""IntelligenceService over a real in-process gRPC server (ephemeral port)."""
from __future__ import annotations

from collections.abc import Iterator
from concurrent import futures
from types import SimpleNamespace

import grpc
import pytest
from msn.ai.v1 import ai_pb2, ai_pb2_grpc
from msn.common.v1 import common_pb2 as cpb
from msn_ai import product
from msn_ai.core.settings import Settings

from .conftest import CLEAR_REQUEST, VAGUE_REQUEST

SCOPE = cpb.TenantScope(tenant_id="t1", project_id="p1", principal="user:alice")


@pytest.fixture
def stub() -> Iterator[ai_pb2_grpc.IntelligenceServiceStub]:
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=4))
    names = product.register(server, SimpleNamespace(settings=Settings(llm_mode="fake")))
    assert names == ["msn.ai.v1.IntelligenceService"]
    port = server.add_insecure_port("127.0.0.1:0")
    server.start()
    ch = grpc.insecure_channel(f"127.0.0.1:{port}")
    yield ai_pb2_grpc.IntelligenceServiceStub(ch)
    ch.close()
    server.stop(None)


def test_assess_risk(stub: ai_pb2_grpc.IntelligenceServiceStub) -> None:
    r = stub.AssessRisk(ai_pb2.AssessRiskRequest(scope=SCOPE, title="Refund flow", touched_paths=["src/billing/x.ts"]))
    assert r.tier == cpb.RISK_TIER_T3 and r.decided_by == cpb.DECIDED_BY_RULE
    assert r.max_autonomy == cpb.AUTONOMY_LEVEL_L2 and r.reasons
    o = stub.AssessRisk(ai_pb2.AssessRiskRequest(scope=SCOPE, title="Refund flow", human_override="t2"))
    assert o.tier == cpb.RISK_TIER_T2 and o.decided_by == cpb.DECIDED_BY_HUMAN
    with pytest.raises(grpc.RpcError) as e:
        stub.AssessRisk(ai_pb2.AssessRiskRequest(scope=SCOPE, title="x", human_override="T9"))
    assert e.value.code() is grpc.StatusCode.INVALID_ARGUMENT
    with pytest.raises(grpc.RpcError) as e2:
        stub.AssessRisk(ai_pb2.AssessRiskRequest(title="x"))
    assert e2.value.code() is grpc.StatusCode.INVALID_ARGUMENT


def test_clarify(stub: ai_pb2_grpc.IntelligenceServiceStub) -> None:
    r = stub.Clarify(ai_pb2.ClarifyRequest(scope=SCOPE, request=VAGUE_REQUEST, tier=cpb.RISK_TIER_T1))
    assert not r.ready_for_spec and 0 < len(r.questions) <= 4 and r.threshold == pytest.approx(0.4)
    assert all(q.recommended in q.options for q in r.questions)
    assert all(q.rationale for q in r.questions)  # every question says why it is asked (shown to the human)
    ok = stub.Clarify(ai_pb2.ClarifyRequest(scope=SCOPE, request=CLEAR_REQUEST, tier=cpb.RISK_TIER_T2))
    assert ok.ready_for_spec and not ok.questions


def test_draft_plan_replay_pipeline(stub: ai_pb2_grpc.IntelligenceServiceStub) -> None:
    spec = stub.DraftSpec(ai_pb2.DraftSpecRequest(scope=SCOPE, work_item_id="WI-1", request=CLEAR_REQUEST,
                                                  tier=cpb.RISK_TIER_T3))
    assert len(spec.acceptance) == 4 and spec.acceptance[0].min_proof_level == cpb.PROOF_LEVEL_P3
    assert spec.behaviors_ears and spec.non_goals == ["SMS reset"]
    plan = stub.PlanWork(ai_pb2.PlanWorkRequest(scope=SCOPE, work_item_id="WI-1", spec=spec, tier=cpb.RISK_TIER_T3))
    assert plan.consensus_required and plan.plan_hash and plan.consensus_notes[0] == "risk_tier=T3"
    assert plan.tasks[0].role == cpb.AGENT_ROLE_ARCHITECT and plan.tasks[0].output_contract
    assert all("Done when" in t.description for t in plan.tasks)  # every task carries what / why / done when
    replay = stub.ReplaySpec(ai_pb2.ReplaySpecRequest(scope=SCOPE, spec=spec))
    assert replay.score >= 0.8


def test_draft_spec_blocked_without_acceptance(stub: ai_pb2_grpc.IntelligenceServiceStub) -> None:
    with pytest.raises(grpc.RpcError) as e:
        stub.DraftSpec(ai_pb2.DraftSpecRequest(scope=SCOPE, request=VAGUE_REQUEST, tier=cpb.RISK_TIER_T1))
    assert e.value.code() is grpc.StatusCode.FAILED_PRECONDITION and "BLOCKED_SPEC" in (e.value.details() or "")


def test_plan_requires_tier_and_valid_spec(stub: ai_pb2_grpc.IntelligenceServiceStub) -> None:
    with pytest.raises(grpc.RpcError) as e:
        stub.PlanWork(ai_pb2.PlanWorkRequest(scope=SCOPE, spec=ai_pb2.SpecDraft(goal="x")))
    assert e.value.code() is grpc.StatusCode.INVALID_ARGUMENT
    with pytest.raises(grpc.RpcError) as e2:
        stub.PlanWork(ai_pb2.PlanWorkRequest(scope=SCOPE, spec=ai_pb2.SpecDraft(goal="x"), tier=cpb.RISK_TIER_T1))
    assert e2.value.code() is grpc.StatusCode.INVALID_ARGUMENT
    r = stub.ReplaySpec(ai_pb2.ReplaySpecRequest(scope=SCOPE, spec=ai_pb2.SpecDraft(goal="x")))
    assert r.score == 0.0 and r.gaps


def test_discover_returns_a_brief_for_the_g0_signoff(stub: ai_pb2_grpc.IntelligenceServiceStub) -> None:
    r = stub.Discover(ai_pb2.DiscoverRequest(scope=SCOPE, request=CLEAR_REQUEST, tier=cpb.RISK_TIER_T3))
    assert r.phase in ("discover", "define")
    assert "problem" in dict(r.brief) and "assumptions" in dict(r.brief)
    assert r.required_topics
    with pytest.raises(grpc.RpcError):
        stub.Discover(ai_pb2.DiscoverRequest(scope=SCOPE, request="  "))
