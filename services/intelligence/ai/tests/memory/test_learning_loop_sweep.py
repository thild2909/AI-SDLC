"""Learning loop at task end (CaptureTaskEnd → record_task_outcome / feedback) and the per-tenant maintenance sweep."""
from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import grpc
import pytest
from google.protobuf import struct_pb2
from memfx import unique_tenant
from msn.ai.v1 import ai_pb2, ai_pb2_grpc
from msn.common.v1 import common_pb2
from test_memory_grpc import free_port

from msn_ai.core.server import build_server
from msn_ai.core.vocabulary import AgentRole
from msn_ai.memory import (
    DEFAULT_EXTRACTOR_IDS,
    InMemoryMemoryStore,
    ManualClock,
    MemoryActor,
    MemoryManager,
    RetrieveQuery,
    WriteInput,
    sequential_ids,
)
from msn_ai.memory.grpc_service import register
from msn_ai.memory.maintenance import MemorySweeper, sweep_all


def _manager(store: Any, tenant: str) -> MemoryManager:
    return MemoryManager(store, clock=ManualClock("2026-03-01T00:00:00.000Z"), ids=sequential_ids(f"{tenant}_"),
                         rule_extractors=DEFAULT_EXTRACTOR_IDS)


def _seed(m: MemoryManager, tenant: str) -> tuple[MemoryActor, str]:
    human = MemoryActor(tenant_id=tenant, project_id="p1", principal="human:owner", role=AgentRole.ARCHITECT)
    u = m.write(WriteInput(actor=human, idempotency_key="adr-7", form="semantic", domain="decision",  # type: ignore[arg-type]
                           scope="project", subject="adr.007.auth", text="ADR-7: API authentication uses OAuth2 with JWT access tokens",
                           evidence_refs=["ev_adr7"]))
    m.transition(human, u.memory_id, "validated", reason="merged")
    m.transition(human, u.memory_id, "approved", reason="board")
    return human, u.memory_id


def _retrieve(m: MemoryManager, tenant: str, task_ref: str) -> str:
    dev = MemoryActor(tenant_id=tenant, project_id="p1", principal="agent:developer", role=AgentRole.DEVELOPER)
    r = m.retrieve(RetrieveQuery(actor=dev, task_contract_ref=task_ref, profile_id="developer.feature",
                                 query="implement API authentication JWT", token_budget=16000))
    assert r.items, "seed memory must be retrieved"
    return r.retrieval_id


def test_record_task_outcome_uses_the_task_retrievals(make_store: Any) -> None:
    tenant = unique_tenant("loop")
    m = _manager(make_store(), tenant)
    human, mem_id = _seed(m, tenant)
    r_task = _retrieve(m, tenant, "T-9@hash123")  # ContextService ref: task_id@contract_hash
    r_other = _retrieve(m, tenant, "T-10")
    ids = m.record_task_outcome(human, "T-9", "success", feedback={mem_id: "helpful"})
    assert ids == [r_task]
    usage = {u.retrieval_id: u for u in m.store.list_usage(tenant, memory_id=mem_id)}
    assert usage[r_task].task_outcome == "success" and usage[r_task].feedback == "helpful"
    assert usage[r_other].task_outcome is None
    # explicit retrieval ids (context package telemetry) are honoured; unknown ids are skipped
    assert m.record_task_outcome(human, "", "failure", retrieval_ids=[r_other, "ret_unknown"]) == [r_other]
    other_tenant = MemoryActor(tenant_id=unique_tenant("x"), project_id=None, principal="human:x",
                               role=AgentRole.ARCHITECT)
    assert m.record_task_outcome(other_tenant, "T-9", "success", retrieval_ids=[r_task]) == []  # tenant-scoped


def test_capture_task_end_records_outcome_over_grpc() -> None:
    tenant = unique_tenant("cap")
    m = _manager(InMemoryMemoryStore(), tenant)
    _, mem_id = _seed(m, tenant)
    rid = _retrieve(m, tenant, "T-1")
    port = free_port()
    server = build_server([register], SimpleNamespace(memory_manager=m), port)
    server.start()
    try:
        with grpc.insecure_channel(f"127.0.0.1:{port}") as ch:
            ep = struct_pb2.Struct()
            ep.update({"summary": "done", "memory_feedback": {mem_id: "used"}})
            ai_pb2_grpc.MemoryServiceStub(ch).CaptureTaskEnd(ai_pb2.CaptureRequest(
                scope=common_pb2.TenantScope(tenant_id=tenant, project_id="p1", principal="system:harness",
                                             role=common_pb2.AGENT_ROLE_ORCHESTRATOR),
                task_id="T-1", outcome="OUTCOME_READY_FOR_VERIFICATION", evidence_ids=["ev_1"], episode=ep))
    finally:
        server.stop(None)
    u = m.store.list_usage(tenant, retrieval_id=rid)[0]
    assert (u.task_outcome, u.feedback) == ("success", "used")


class _Boom(MemoryManager):
    def sweep(self, actor: MemoryActor, as_of: str | None = None) -> Any:
        if actor.tenant_id.endswith("bad"):
            raise RuntimeError("tenant store broken")
        return super().sweep(actor, as_of)


def test_sweep_all_is_per_tenant_and_isolates_errors() -> None:
    store = InMemoryMemoryStore()
    good, bad = unique_tenant("good"), unique_tenant("bad") + "bad"
    m = _Boom(store, clock=ManualClock("2026-03-01T00:00:00.000Z"), ids=sequential_ids("sw_"))
    _seed(m, good)
    _seed(m, bad)
    run = sweep_all(m, as_of="2030-01-01T00:00:00.000Z")
    assert set(store.list_tenants()) == {good, bad}
    assert good in run.swept and bad in run.errors and "broken" in run.errors[bad]
    assert run.swept[good].revalidation.checked == 0  # no verifier/authoritative source: nothing revalidated


def test_sweep_skips_stores_without_tenant_enumeration_and_sweeper_lifecycle() -> None:
    m = _manager(InMemoryMemoryStore(), "t")
    m.store = SimpleNamespace()  # type: ignore[assignment]
    assert sweep_all(m).swept == {}
    with pytest.raises(ValueError):
        MemorySweeper(m, 0)
    s = MemorySweeper(_manager(InMemoryMemoryStore(), "t"), 0.01).start()
    import time
    time.sleep(0.05)
    s.stop()
    assert s.last is not None and s.last.errors == {}
