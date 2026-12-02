"""IntelligenceService.TriageDeployment: the gRPC twin of POST /v1/ops/triage (same agent, same report, rule mode)."""
from __future__ import annotations

from concurrent import futures
from types import SimpleNamespace
from typing import Any

import grpc
import pytest
from google.protobuf import json_format
from msn.ai.v1 import ai_pb2, ai_pb2_grpc
from msn.common.v1 import common_pb2

from msn_ai.ops import DeploymentTriageAgent, TriageRequest
from msn_ai.ops.convert import report_to_pb, request_from_pb


def req(**over: Any) -> TriageRequest:
    """A production verification failure with a suspect code change (as in test_deploy_triage.py)."""
    base: dict[str, Any] = {
        "trigger": "verify_failed", "releaseId": "rel-1", "deploymentId": "dep-1", "projectId": "p1", "version": "v1.4.0",
        "environment": "prod-eu", "environmentKind": "production", "production": True,
        "reason": "verification failed: smoke: 2/2 smoke checks failed", "healthy": True,
        "verify": [{"kind": "smoke", "passed": False, "examined": 2, "total": 2,
                    "summary": "2/2 smoke checks failed: [checkout (status 500) orders (status 500)]",
                    "observations": {"method": "http"}},
                   {"kind": "canary", "passed": False, "notRun": True, "summary": "not run: smoke failed"}],
        "changes": [{"ref": "CS-1", "workItemId": "WI-7", "taskId": "T-3", "title": "Refactor checkout pricing service",
                     "riskTier": "T2", "headCommit": "abc1234", "files": ["src/checkout/pricing.ts"],
                     "diffSummary": "pricing: new discount rounding"},
                    {"ref": "CS-2", "workItemId": "WI-8", "title": "Update docs", "riskTier": "T0", "files": ["docs/readme.md"]}],
        "logs": [{"line": "GET /healthz 200", "stream": "stdout"},
                 {"line": "TypeError: Cannot read properties of undefined (reading 'discount') at checkout pricing",
                  "stream": "stderr", "source": "api"}],
        "rollback": {"available": True, "strategy": "redeploy_previous", "toVersion": "v1.3.9"},
    }
    base.update(over)
    return TriageRequest.model_validate(base)


def pb_request(**over: Any) -> ai_pb2.TriageDeploymentRequest:
    m = ai_pb2.TriageDeploymentRequest(scope=common_pb2.TenantScope(tenant_id="t1", principal="system:deployments"))
    json_format.ParseDict(req(**over).model_dump(mode="json"), m)
    return m


def test_request_conversion_keeps_presence_and_defaults() -> None:
    m = pb_request(metrics=[{"name": "error_rate", "current": 0.0, "baseline": 0.0}, {"name": "p99", "current": 3.0}])
    r, mode = request_from_pb(m)
    assert mode == "" and r.release_id == "rel-1" and r.healthy is True
    assert r.metrics[0].current == 0.0 and r.metrics[0].baseline == 0.0 and r.metrics[0].higher_is_worse is True
    assert r.metrics[1].baseline is None and r.metrics[1].threshold is None
    assert r.verify[1].not_run is True and r.rollback.to_version == "v1.3.9" and r.changes[0].files == ["src/checkout/pricing.ts"]
    m.ClearField("healthy")
    m.metrics[1].higher_is_worse = False
    r2, _ = request_from_pb(m)
    assert r2.healthy is None and r2.metrics[1].higher_is_worse is False


def test_report_round_trip() -> None:
    rep = DeploymentTriageAgent(mode="rule").triage(req(), tenant_id="t1")
    pb = report_to_pb(rep, ai_pb2.DeploymentTriageReport())
    assert pb.report_id == rep.report_id and pb.recommended_action == "rollback" and pb.side_effects == "none"
    assert pb.suspected_change_ref == "CS-1" and pb.hypotheses[0].evidence_refs and pb.decided_by == "rule"


@pytest.fixture
def stub() -> Any:
    from msn_ai.product.service import IntelligenceServicer

    agents: list[str | None] = []

    def agent(mode: str | None) -> DeploymentTriageAgent:
        agents.append(mode)
        return DeploymentTriageAgent(mode="rule")

    server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
    ai_pb2_grpc.add_IntelligenceServiceServicer_to_server(
        IntelligenceServicer(SimpleNamespace(), triage_agent=agent), server)  # type: ignore[arg-type]
    port = server.add_insecure_port("127.0.0.1:0")
    server.start()
    ch = grpc.insecure_channel(f"127.0.0.1:{port}")
    yield ai_pb2_grpc.IntelligenceServiceStub(ch), agents
    ch.close()
    server.stop(None)


def test_grpc_triage_deployment(stub: Any) -> None:
    s, agents = stub
    m = pb_request()
    m.mode = "rule"
    out: ai_pb2.DeploymentTriageReport = s.TriageDeployment(m, timeout=10)
    assert out.recommended_action == "rollback" and out.decided_by == "rule" and out.side_effects == "none"
    assert out.suspected_change_ref == "CS-1" and list(out.allowed_actions) and out.hypotheses[0].evidence_refs
    assert agents == ["rule"]
    with pytest.raises(grpc.RpcError) as e:
        s.TriageDeployment(ai_pb2.TriageDeploymentRequest(scope=common_pb2.TenantScope(tenant_id="t1"),
                                                          trigger="explode", release_id="r", deployment_id="d"))
    assert e.value.code() == grpc.StatusCode.INVALID_ARGUMENT
    with pytest.raises(grpc.RpcError) as e:
        s.TriageDeployment(ai_pb2.TriageDeploymentRequest(trigger="verify_failed", release_id="r", deployment_id="d"))
    assert e.value.code() == grpc.StatusCode.INVALID_ARGUMENT  # no tenant
    bad = pb_request()
    bad.mode = "yolo"
    with pytest.raises(grpc.RpcError) as e:
        s.TriageDeployment(bad)
    assert e.value.code() == grpc.StatusCode.INVALID_ARGUMENT


def test_unconfigured_triage_is_unimplemented() -> None:
    from msn_ai.product.service import IntelligenceServicer

    class Ctx:
        def abort(self, code: Any, msg: str) -> None:
            raise RuntimeError(f"{code.name}: {msg}")

    with pytest.raises(RuntimeError, match="UNIMPLEMENTED"):
        IntelligenceServicer(SimpleNamespace()).TriageDeployment(pb_request(), Ctx())  # type: ignore[arg-type]
