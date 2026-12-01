"""MemoryService gRPC round trip on an ephemeral port (core.server.build_server + register), both stores."""
from __future__ import annotations

import socket
from collections.abc import Iterator
from types import SimpleNamespace
from typing import Any

import grpc
import pytest
from google.protobuf import struct_pb2
from grpc_health.v1 import health_pb2, health_pb2_grpc
from memfx import unique_tenant
from msn.ai.v1 import ai_pb2, ai_pb2_grpc
from msn.common.v1 import common_pb2
from msn_ai.core.server import build_server
from msn_ai.memory import DEFAULT_EXTRACTOR_IDS, ManualClock, MemoryManager, sequential_ids
from msn_ai.memory.grpc_service import register


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture
def stub(make_store: Any) -> Iterator[tuple[Any, Any, str]]:
    tenant = unique_tenant("grpc")
    m = MemoryManager(make_store(), clock=ManualClock("2026-03-01T00:00:00.000Z"), ids=sequential_ids(f"{tenant}_"),
                      rule_extractors=DEFAULT_EXTRACTOR_IDS)
    port = free_port()
    server = build_server([register], SimpleNamespace(memory_manager=m), port)
    server.start()
    channel = grpc.insecure_channel(f"127.0.0.1:{port}")
    try:
        yield ai_pb2_grpc.MemoryServiceStub(channel), channel, tenant
    finally:
        channel.close()
        server.stop(None)


def scope(tenant: str, role: int, principal: str, project: str = "p1") -> Any:
    return common_pb2.TenantScope(tenant_id=tenant, project_id=project, principal=principal, role=role)


def st(d: dict[str, Any]) -> Any:
    s = struct_pb2.Struct()
    s.update(d)
    return s


def test_memory_service_round_trip(stub: tuple[Any, Any, str]) -> None:
    svc, channel, t = stub
    health = health_pb2_grpc.HealthStub(channel).Check(health_pb2.HealthCheckRequest(service="msn.ai.v1.MemoryService"))
    assert health.status == health_pb2.HealthCheckResponse.SERVING
    human = scope(t, common_pb2.AGENT_ROLE_ARCHITECT, "human:owner")
    dev = scope(t, common_pb2.AGENT_ROLE_DEVELOPER, "agent:developer")

    u = svc.Write(ai_pb2.MemoryWriteRequest(scope=human, idempotency_key="adr-7", memory=ai_pb2.MemoryUnit(
        form="semantic", domain="decision", subject="adr.007.auth",
        text="ADR-7: API authentication uses OAuth2 with JWT access tokens", content=st({"decision": "OAuth2 + JWT"}),
        evidence_ids=["ev_adr7"])))
    assert u.lifecycle_status == "candidate" and u.trust == common_pb2.TRUST_LEVEL_INTERNAL and u.project_id == "p1"
    svc.Transition(ai_pb2.TransitionRequest(scope=human, memory_id=u.memory_id, to="validated", reason="merged"))
    a = svc.Transition(ai_pb2.TransitionRequest(scope=human, memory_id=u.memory_id, to="approved", reason="board"))
    assert a.lifecycle_status == "approved" and a.trust == common_pb2.TRUST_LEVEL_APPROVED

    r = svc.Retrieve(ai_pb2.RetrieveRequest(scope=dev, task_id="T-1", profile_id="developer.feature",
                                            query="implement API authentication JWT", token_budget=16000),
                     metadata=(("x-msn-agent-run-id", "ar_1"),))
    assert not r.abstained and r.items[0].memory.memory_id == u.memory_id
    assert r.items[0].framing == "reference" and r.items[0].rendered.startswith("<memory-data nonce=")
    fb = svc.Feedback(ai_pb2.FeedbackRequest(scope=dev, retrieval_id=r.retrieval_id, memory_id=u.memory_id,
                                             signal="helpful"))
    assert fb.code == common_pb2.ERROR_CODE_UNSPECIFIED
    bad = svc.Feedback(ai_pb2.FeedbackRequest(scope=dev, retrieval_id="ret_nope", memory_id=u.memory_id, signal="used"))
    assert bad.code == common_pb2.ERROR_CODE_NOT_FOUND

    trail = svc.Explain(ai_pb2.MemoryRef(scope=human, memory_id=u.memory_id))
    assert trail["approved_by"] == "human:owner" and trail["usage"][0]["agent_run_id"] == "ar_1"

    cap = svc.CaptureTaskEnd(ai_pb2.CaptureRequest(
        scope=scope(t, common_pb2.AGENT_ROLE_ORCHESTRATOR, "system:harness"), task_id="T-1", outcome="failure",
        evidence_ids=["ev_run_1"], episode=st({"error": "jest ESM import error in auth.test.ts", "summary": "tests red"})))
    assert len(cap.candidate_ids) == 2  # task episode + failure signature (observed)

    with pytest.raises(grpc.RpcError) as e1:
        svc.Forget(ai_pb2.ForgetRequest(scope=dev, selector=st({"kind": "ids", "ids": [u.memory_id]}), reason="erasure"))
    assert e1.value.code() == grpc.StatusCode.PERMISSION_DENIED
    assert dict(e1.value.trailing_metadata())["x-msn-error-reason"] == "FORBIDDEN"
    f = svc.Forget(ai_pb2.ForgetRequest(scope=human, selector=st({"kind": "ids", "ids": [u.memory_id]}),
                                        reason="erasure", hard=True))
    assert f.affected == 1 and f.audit_id
    with pytest.raises(grpc.RpcError) as e2:
        svc.Explain(ai_pb2.MemoryRef(scope=human, memory_id=u.memory_id))
    assert e2.value.code() == grpc.StatusCode.NOT_FOUND

    cons = svc.Consolidate(ai_pb2.ConsolidateRequest(scope=human, mode="batch"))
    assert cons.job_id and cons.patterns == 0


def test_memory_service_rejects_bad_requests(stub: tuple[Any, Any, str]) -> None:
    svc, _, t = stub
    with pytest.raises(grpc.RpcError) as e:
        svc.Retrieve(ai_pb2.RetrieveRequest(scope=scope(t, common_pb2.AGENT_ROLE_UNSPECIFIED, "x"), token_budget=10))
    assert e.value.code() == grpc.StatusCode.INVALID_ARGUMENT
    with pytest.raises(grpc.RpcError) as e2:
        svc.Write(ai_pb2.MemoryWriteRequest(
            scope=scope(t, common_pb2.AGENT_ROLE_DEVELOPER, "agent:developer"), idempotency_key="mt",
            memory=ai_pb2.MemoryUnit(form="semantic", domain="failure", subject="s", text="x", evidence_ids=["e"]),
            touched_tenants=[t, "other_tenant"]))
    assert e2.value.code() == grpc.StatusCode.PERMISSION_DENIED  # multi-tenant run → no memory
    with pytest.raises(grpc.RpcError) as e3:
        svc.Write(ai_pb2.MemoryWriteRequest(
            scope=scope(t, common_pb2.AGENT_ROLE_DEVELOPER, "agent:developer"), idempotency_key="sec",
            memory=ai_pb2.MemoryUnit(form="semantic", domain="failure", subject="s",
                                     text="key AKIAIOSFODNN7EXAMPLE", evidence_ids=["e"])))
    assert e3.value.code() == grpc.StatusCode.PERMISSION_DENIED
    assert dict(e3.value.trailing_metadata())["x-msn-error-reason"] == "SECRET_DETECTED"
    with pytest.raises(grpc.RpcError) as e4:
        svc.Forget(ai_pb2.ForgetRequest(scope=scope(t, common_pb2.AGENT_ROLE_ARCHITECT, "human:o"),
                                        selector=st({"kind": "nope"}), reason="erasure"))
    assert e4.value.code() == grpc.StatusCode.INVALID_ARGUMENT
