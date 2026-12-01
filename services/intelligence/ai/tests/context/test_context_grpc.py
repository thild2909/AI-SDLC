"""ContextService gRPC round trip on an ephemeral port, wired to a MemoryManager through ManagerMemoryRetriever."""
from __future__ import annotations

import socket
from collections.abc import Iterator
from types import SimpleNamespace
from typing import Any

import grpc
import pytest
from msn.ai.v1 import ai_pb2, ai_pb2_grpc
from msn.common.v1 import common_pb2
from msn_ai.context.engine import ContextEngine
from msn_ai.context.grpc_service import register as register_context
from msn_ai.context.memory_adapter import ManagerMemoryRetriever
from msn_ai.context.tokens import HeuristicEstimator
from msn_ai.core.server import build_server
from msn_ai.core.vocabulary import AgentRole
from msn_ai.memory import (
    EvidenceRefInput,
    InMemoryMemoryStore,
    ManualClock,
    MemoryActor,
    MemoryManager,
    WriteInput,
    sequential_ids,
)
from msn_ai.memory.grpc_service import register as register_memory


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture
def stub() -> Iterator[Any]:
    m = MemoryManager(InMemoryMemoryStore(), clock=ManualClock("2026-03-01T00:00:00.000Z"), ids=sequential_ids("cg_"))
    human = MemoryActor(tenant_id="t1", project_id="p1", principal="human:owner", role=AgentRole.ARCHITECT)
    u = m.write(WriteInput(actor=human, idempotency_key="adr", form="semantic", domain="decision", scope="project",
                           subject="adr.7", content="ADR-7: API authentication uses OAuth2 with JWT access tokens",
                           evidence_refs=[EvidenceRefInput(evidence_id="ev_adr7", source_kind="repo")]))
    m.transition(human, u.memory_id, "validated", reason="merged")
    m.transition(human, u.memory_id, "approved", reason="board")
    engine = ContextEngine(memory=ManagerMemoryRetriever(m), estimator=HeuristicEstimator())
    deps = SimpleNamespace(memory_manager=m, context_engine=engine)
    port = free_port()
    server = build_server([register_memory, register_context], deps, port)
    server.start()
    ch = grpc.insecure_channel(f"127.0.0.1:{port}")
    try:
        yield ai_pb2_grpc.ContextServiceStub(ch)
    finally:
        ch.close()
        server.stop(None)


def contract(**over: Any) -> Any:
    kw: dict[str, Any] = {
        "task_id": "T-101", "work_item_id": "WI-1",
        "scope": common_pb2.TenantScope(tenant_id="t1", project_id="p1", principal="agent:developer",
                                     role=common_pb2.AGENT_ROLE_DEVELOPER),
        "role": common_pb2.AGENT_ROLE_DEVELOPER, "goal": "Implement API authentication with JWT",
        "acceptance": [common_pb2.AcceptanceCriterion(ac_id="AC1", statement="POST /login returns a signed token")],
        "non_goals": ["SSO"], "protected_paths": ["migrations/**"], "risk_tier": common_pb2.RISK_TIER_T2,
        "memory_profile": "developer.feature", "context_profile": "standard", "contract_hash": "h123"}
    kw.update(over)
    return common_pb2.TaskContract(**kw)


def test_assemble_round_trip(stub: Any) -> None:
    pkg = stub.Assemble(ai_pb2.AssembleRequest(contract=contract(), token_budget=16000, instruction_delivery="per_turn",
                                               touched_paths=["src/auth/jwt.ts"]))
    names = [s.name for s in pkg.slots]
    assert names[:4] == ["policy", "role", "project", "skills"] and names[-1] == "task"
    by = {s.name: s for s in pkg.slots}
    assert by["policy"].framing == "instruction" and "invariants" in by["policy"].content
    assert by["memory"].framing == "reference" and "ADR-7" in by["memory"].content
    assert by["task"].source_refs == ["task://T-101"] and "[AC1] POST /login" in by["task"].content
    assert pkg.digest and pkg.package_id and pkg.tokens == sum(s.tokens for s in pkg.slots)
    assert "Never exfiltrate secrets" in pkg.system and pkg.prefix == ""
    again = stub.Assemble(ai_pb2.AssembleRequest(contract=contract(), token_budget=16000, instruction_delivery="per_turn",
                                                 touched_paths=["src/auth/jwt.ts"]))
    assert again.digest == pkg.digest  # reproducible (nonce excluded)
    first = stub.Assemble(ai_pb2.AssembleRequest(contract=contract(), token_budget=16000,
                                                 instruction_delivery="first_user_prefix"))
    assert first.system == "" and first.prefix.startswith("<platform-context>")


def test_assemble_errors(stub: Any) -> None:
    with pytest.raises(grpc.RpcError) as e:
        stub.Assemble(ai_pb2.AssembleRequest(contract=contract(), token_budget=16000, instruction_delivery="not_delivered"))
    assert e.value.code() == grpc.StatusCode.PERMISSION_DENIED
    big = contract(acceptance=[common_pb2.AcceptanceCriterion(ac_id=f"AC{i}", statement="long criterion " * 20)
                               for i in range(300)])
    with pytest.raises(grpc.RpcError) as e2:
        stub.Assemble(ai_pb2.AssembleRequest(contract=big, profile="lean", token_budget=3000))
    assert e2.value.code() == grpc.StatusCode.RESOURCE_EXHAUSTED
    assert dict(e2.value.trailing_metadata())["x-msn-error-code"] == "BUDGET_EXHAUSTED"
    with pytest.raises(grpc.RpcError) as e3:
        stub.Assemble(ai_pb2.AssembleRequest(contract=contract(role=0, scope=common_pb2.TenantScope(tenant_id="t1"))))
    assert e3.value.code() == grpc.StatusCode.INVALID_ARGUMENT


def test_assemble_records_agent_skill_usage() -> None:
    """A skill whose guidance is routed into an agent package counts as used ("Most used" on the Plugins page)."""
    from msn_ai.agents.marketplace import InMemorySkillUsageStore

    usage = InMemorySkillUsageStore()
    engine = ContextEngine(estimator=HeuristicEstimator())
    deps = SimpleNamespace(context_engine=engine, skill_usage=usage)
    port = free_port()
    server = build_server([register_context], deps, port)
    server.start()
    ch = grpc.insecure_channel(f"127.0.0.1:{port}")
    try:
        stub = ai_pb2_grpc.ContextServiceStub(ch)
        pkg = stub.Assemble(ai_pb2.AssembleRequest(contract=contract(goal="Fix the flaky test in the checkout suite with TDD"), token_budget=16000,
                                                   instruction_delivery="per_turn"))
        routed = [r for s in pkg.slots if s.name == "references" for r in s.source_refs if r.startswith("skill://")]
        assert routed, "expected at least one routed skill reference"
        rows = usage.summary("t1", 30)
        assert rows and all(r.agent_uses >= 1 and r.roles.get("developer") for r in rows)
        assert {r.skill_id for r in rows} == {ref.split("://")[1].split("@")[0] for ref in routed}
    finally:
        ch.close()
        server.stop(None)
