"""Working memory behind the Memory gRPC (per-run scratch for the harness), the production authoritative-source
verifier over knowledge items, SourceChanged (gRPC + knowledge-write notifier), adopted memory profiles."""
from __future__ import annotations

from collections.abc import Iterator
from types import SimpleNamespace
from typing import Any

import grpc
import pytest
from google.protobuf import struct_pb2
from msn.ai.v1 import ai_pb2, ai_pb2_grpc
from msn.common.v1 import common_pb2
from test_memory_grpc import free_port

from msn_ai.core.server import build_server
from msn_ai.core.vocabulary import AgentRole
from msn_ai.knowledge.kb.items import InMemoryItemStore, NewItem, NewVersion
from msn_ai.memory import (
    FakeRedis,
    InMemoryMemoryStore,
    ManualClock,
    MemoryActor,
    MemoryManager,
    RedisMemoryCache,
    RetrieveQuery,
    WriteInput,
    sequential_ids,
)
from msn_ai.memory.grpc_service import register
from msn_ai.memory.profiles import DEFAULT_REGISTRY
from msn_ai.memory.source_verifier import KnowledgeItemSourceVerifier, SourceChangeNotifier, source_refs_of
from msn_ai.memory.types import LifecycleStatus, SourceRef
from msn_ai.memory.working import WorkingMemory

T = "t_ws"
HUMAN = MemoryActor(tenant_id=T, project_id="p1", principal="human:owner", role=AgentRole.ARCHITECT)


def scope(role: int = common_pb2.AGENT_ROLE_DEVELOPER, principal: str = "agent:developer") -> Any:
    return common_pb2.TenantScope(tenant_id=T, project_id="p1", principal=principal, role=role)


def make_items() -> tuple[InMemoryItemStore, Any]:
    items = InMemoryItemStore()
    it = items.create(T, NewItem(item_type="technical_decision", item_key="ADR-7", title="API auth", project_id="p1",
                                 content={"decision": "API authentication uses OAuth2 with JWT access tokens"}),
                      "user:architect")
    return items, items.approve(T, it.item_id, "user:cto")


def manager(items: Any = None, **kw: Any) -> MemoryManager:
    return MemoryManager(InMemoryMemoryStore(), clock=ManualClock("2026-03-01T00:00:00.000Z"),
                         ids=sequential_ids("ws_"), verifier=KnowledgeItemSourceVerifier(items) if items else None, **kw)


def seed_adr_memory(m: MemoryManager, decision: str = "OAuth2 with JWT access tokens", ref: str = "ADR-7") -> str:
    u = m.write(WriteInput(actor=HUMAN, idempotency_key=f"adr:{decision}", form="semantic", domain="decision",  # type: ignore[arg-type]
                           scope="project", subject="adr.007.auth", content={"adr_id": ref, "decision": decision},
                           text=f"{ref}: {decision}", evidence_refs=["ev_adr7"],
                           authoritative_source=SourceRef(kind="adr", ref=ref)))
    m.transition(HUMAN, u.memory_id, "validated", reason="merged")
    return u.memory_id


@pytest.fixture
def served() -> Iterator[tuple[Any, MemoryManager, InMemoryItemStore]]:
    items, _ = make_items()
    m = manager(items)
    working = WorkingMemory(m, RedisMemoryCache(FakeRedis()))
    port = free_port()
    server = build_server([register], SimpleNamespace(memory_manager=m, working_memory=working), port)
    server.start()
    ch = grpc.insecure_channel(f"127.0.0.1:{port}")
    try:
        yield ai_pb2_grpc.MemoryServiceStub(ch), m, items
    finally:
        ch.close()
        server.stop(None)


# ------------------------------------------------------------------------------------------------ working memory
def test_working_memory_checkpoint_restore_end_over_grpc(served: Any) -> None:
    stub, _, _ = served
    st = struct_pb2.Struct()
    st.update({"plan": ["read failing test", "fix pagination"], "step": 2})
    cp = stub.CheckpointWorking(ai_pb2.WorkingCheckpointRequest(scope=scope(), task_id="T-1", state=st, label="pre-compact"))
    assert cp.found and cp.seq == 1 and cp.label == "pre-compact"
    st2 = struct_pb2.Struct()
    st2.update({"step": 3})
    assert stub.CheckpointWorking(ai_pb2.WorkingCheckpointRequest(scope=scope(), task_id="T-1", state=st2)).seq == 2
    latest = stub.RestoreWorking(ai_pb2.WorkingRestoreRequest(scope=scope(), task_id="T-1"))
    assert latest.found and latest.seq == 2 and dict(latest.state)["step"] == 3 and latest.source == "cache"
    first = stub.RestoreWorking(ai_pb2.WorkingRestoreRequest(scope=scope(), task_id="T-1", seq=1))
    assert first.source == "store" and list(first.state["plan"]) == ["read failing test", "fix pagination"]
    # another role / principal never sees this run's scratch state
    other = stub.RestoreWorking(ai_pb2.WorkingRestoreRequest(
        scope=scope(common_pb2.AGENT_ROLE_QA, "agent:qa"), task_id="T-1"))
    assert not other.found
    assert stub.EndWorking(ai_pb2.WorkingRestoreRequest(scope=scope(), task_id="T-1")).affected >= 1
    assert not stub.RestoreWorking(ai_pb2.WorkingRestoreRequest(scope=scope(), task_id="T-1")).found
    with pytest.raises(grpc.RpcError) as e:
        stub.RestoreWorking(ai_pb2.WorkingRestoreRequest(scope=scope(), task_id=" "))
    assert e.value.code() == grpc.StatusCode.INVALID_ARGUMENT


# ------------------------------------------------------------------------------------------------ verifier
def test_verifier_checks_memories_against_the_approved_knowledge_item() -> None:
    items, adr = make_items()
    m = manager(items)
    v = KnowledgeItemSourceVerifier(items)
    ok = m.get(HUMAN, seed_adr_memory(m))
    res = v.check(tenant_id=T, memory=ok)
    assert res.verdict == "consistent" and res.evidence_id == f"knowledge:{adr.item_id}@v1"
    stale = m.get(HUMAN, seed_adr_memory(m, "sessions in server-side cookies"))
    assert v.check(tenant_id=T, memory=stale).verdict == "inconsistent"
    unknown = m.get(HUMAN, seed_adr_memory(m, "x", ref="ADR-404"))
    assert v.check(tenant_id=T, memory=unknown).verdict == "unavailable"
    res2 = v.resolve(tenant_id=T, project_id="p1", subject="adr.007.auth", candidates=[stale, ok])
    assert (res2.verdict, res2.memory_id) == ("match", ok.memory_id)
    assert v.resolve(tenant_id=T, project_id="p1", subject="s", candidates=[stale]).verdict == "none"
    assert v.resolve(tenant_id=T, project_id="p1", subject="s", candidates=[unknown]).verdict == "unavailable"
    # a draft source is not authoritative; a superseded one invalidates
    draft = items.create(T, NewItem(item_type="technical_decision", item_key="ADR-8", title="t", project_id="p1",
                                    content={"decision": "d"}), "user:a")
    assert v.check(tenant_id=T, memory=m.get(HUMAN, seed_adr_memory(m, "d", ref="ADR-8"))).verdict == "unavailable"
    items.supersede(T, adr.item_id, "user:cto")
    assert v.check(tenant_id=T, memory=ok).verdict == "inconsistent"
    assert ("adr", "ADR-7") in source_refs_of(adr) and ("spec", draft.item_id) in source_refs_of(draft)


def test_source_changed_rpc_revalidates_citing_memories(served: Any) -> None:
    stub, m, _items = served
    ok, stale = seed_adr_memory(m), seed_adr_memory(m, "sessions in server-side cookies")
    r = stub.SourceChanged(ai_pb2.SourceChangedRequest(scope=scope(common_pb2.AGENT_ROLE_ORCHESTRATOR, "service:platform"),
                                                       kind="adr", ref="ADR-7"))
    assert r.checked == 2 and list(r.consistent) == [ok] and list(r.invalidated) == [stale]
    assert m.get(HUMAN, stale).lifecycle_status in (LifecycleStatus.RETIRED, LifecycleStatus.SUPERSEDED,
                                                    LifecycleStatus.REJECTED)
    with pytest.raises(grpc.RpcError) as e:
        stub.SourceChanged(ai_pb2.SourceChangedRequest(scope=scope(), kind="wiki", ref="x"))
    assert e.value.code() == grpc.StatusCode.INVALID_ARGUMENT


def test_knowledge_writes_notify_memory_revalidation() -> None:
    items, adr = make_items()
    m = manager(items)
    mid = seed_adr_memory(m)
    store = SourceChangeNotifier(items, m)
    assert isinstance(store, InMemoryItemStore)  # transparent for mount_knowledge's store detection
    assert store.get(T, adr.item_id).item_key == "ADR-7"  # reads delegate
    store.add_version(T, adr.item_id, NewVersion(content={"decision": "API authentication uses mTLS"}), "user:architect")
    assert m.get(HUMAN, mid).lifecycle_status == LifecycleStatus.VALIDATED  # draft v2 does not change the approved v1
    store.approve(T, adr.item_id, "user:cto", version=2)
    assert m.get(HUMAN, mid).lifecycle_status != LifecycleStatus.VALIDATED  # newer authoritative source wins
    # without a verifier the hook reports unavailable (fail safe) and the notifier never fails the write
    m2 = manager()
    mid2 = seed_adr_memory(m2)
    out = SourceChangeNotifier(items, m2).notify(T, None, adr.item_id, "approve")
    assert out["adr:ADR-7"].unavailable == [mid2]

    class Broken:
        def on_authoritative_source_changed(self, *a: Any) -> Any:
            raise RuntimeError("db down")

    assert SourceChangeNotifier(items, Broken()).retire(T, adr.item_id, "user:cto").status == "retired"


# ------------------------------------------------------------------------------------------------ adopted profiles
def test_adopted_memory_profile_is_used_for_name_resolution_only() -> None:
    base = DEFAULT_REGISTRY.get("developer.feature")
    adopted = base.model_copy(update={"version": base.version + 1, "max_items": 3})
    calls: list[tuple[str, str]] = []

    def overlay(tenant: str, name: str) -> Any:
        calls.append((tenant, name))
        return adopted if tenant == T and name == base.name else None

    m = manager(profile_overlay=overlay)
    dev = MemoryActor(tenant_id=T, project_id="p1", principal="agent:developer", role=AgentRole.DEVELOPER)
    assert m.resolve_profile(T, AgentRole.DEVELOPER, "developer.feature").profile_id == adopted.profile_id
    assert m.resolve_profile("other", AgentRole.DEVELOPER, "developer.feature").profile_id == base.profile_id
    assert m.resolve_profile(T, AgentRole.DEVELOPER, base.profile_id).profile_id == base.profile_id  # pin honoured
    # the adopted exact id resolves for retrieval (it exists only for this tenant)
    r = m.retrieve(RetrieveQuery(actor=dev, task_contract_ref="T-1", profile_id=adopted.profile_id, query="auth",
                                 token_budget=8000))
    assert r.profile_id == adopted.profile_id
    with pytest.raises(Exception, match="Unknown memory requirement profile"):
        m.retrieve(RetrieveQuery(actor=dev.model_copy(update={"tenant_id": "other"}), task_contract_ref="T-1",
                                 profile_id=adopted.profile_id, query="auth", token_budget=8000))
    # an overlay that is not newer (or for another role) is ignored; a failing overlay falls back
    assert manager(profile_overlay=lambda t, n: base).resolve_profile(T, AgentRole.DEVELOPER, "developer.feature") == base

    def broken(t: str, n: str) -> Any:
        raise RuntimeError("loop c down")

    assert manager(profile_overlay=broken).resolve_profile(T, AgentRole.DEVELOPER, None, "feature") == base
