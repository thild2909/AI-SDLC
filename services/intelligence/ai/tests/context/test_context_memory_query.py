"""AssembleRequest.memory_query: the harness's failure signature overrides the goal-derived memory retrieval query."""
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
from msn_ai.memory import InMemoryMemoryStore, ManualClock, MemoryManager, sequential_ids


class SpyRetriever:
    """Records the query the engine's memory source retrieves with; delegates to the real retriever."""

    def __init__(self, inner: ManagerMemoryRetriever) -> None:
        self.inner = inner
        self.queries: list[str | None] = []

    def retrieve(self, **kw: Any) -> Any:
        self.queries.append(kw.get("query"))
        return self.inner.retrieve(**kw)


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.fixture
def env() -> Iterator[tuple[Any, SpyRetriever]]:
    m = MemoryManager(InMemoryMemoryStore(), clock=ManualClock("2026-03-01T00:00:00.000Z"), ids=sequential_ids("mq_"))
    spy = SpyRetriever(ManagerMemoryRetriever(m))
    engine = ContextEngine(memory=spy, estimator=HeuristicEstimator())
    port = _free_port()
    server = build_server([register_context], SimpleNamespace(memory_manager=m, context_engine=engine), port)
    server.start()
    ch = grpc.insecure_channel(f"127.0.0.1:{port}")
    try:
        yield ai_pb2_grpc.ContextServiceStub(ch), spy
    finally:
        ch.close()
        server.stop(None)


def _contract() -> Any:
    return common_pb2.TaskContract(
        task_id="T-7", scope=common_pb2.TenantScope(tenant_id="t1", project_id="p1", principal="agent:developer",
                                                    role=common_pb2.AGENT_ROLE_DEVELOPER),
        role=common_pb2.AGENT_ROLE_DEVELOPER, goal="Implement password reset", memory_profile="developer.feature")


def test_memory_query_overrides_the_goal(env: tuple[Any, SpyRetriever]) -> None:
    stub, spy = env
    sig = "unit_test failed: TypeError: cannot read properties of undefined (reading 'token') at reset.ts:42"
    stub.Assemble(ai_pb2.AssembleRequest(contract=_contract(), token_budget=16000, memory_query=sig))
    assert spy.queries == [sig]


def test_empty_memory_query_keeps_the_goal(env: tuple[Any, SpyRetriever]) -> None:
    stub, spy = env
    stub.Assemble(ai_pb2.AssembleRequest(contract=_contract(), token_budget=16000))
    stub.Assemble(ai_pb2.AssembleRequest(contract=_contract(), token_budget=16000, memory_query="   "))
    assert spy.queries == ["Implement password reset", "Implement password reset"]
