"""Production wiring of the gaps closed in the intelligence service: knowledge slot, learning + Loop C lifecycle HTTP,
adoption overlays, learned-skill adoption check, memory verifier / working memory / source-changed hook, sweep policy,
AdoptionService registrar (offline: in-memory stores, fake LLM)."""
from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient
from langgraph.checkpoint.memory import InMemorySaver
from test_server_main import _FakeHarness

from msn_ai.core.settings import Settings
from msn_ai.http_api import create_app
from msn_ai.knowledge.kb.items import InMemoryItemStore
from msn_ai.knowledge.memory_store import InMemoryKgStore
from msn_ai.learning import adoption_grpc
from msn_ai.learning.adopted import LoopCAdoptions
from msn_ai.memory.source_verifier import KnowledgeItemSourceVerifier
from msn_ai.memory.store.memory_store import InMemoryMemoryStore
from msn_ai.memory.working import WorkingMemory
from msn_ai.server_main import build_deps, registrars, start_memory_sweeper


@pytest.fixture()
def deps(monkeypatch: pytest.MonkeyPatch) -> Any:
    monkeypatch.setenv("MSN_AUTH_DEV_TOKENS", "adm=acme:ann:admin,mem=acme:max:member")
    monkeypatch.setenv("MSN_EMBEDDING_MODE", "hashing")
    return build_deps(Settings(llm_mode="fake"), kg_store=InMemoryKgStore(), memory_store=InMemoryMemoryStore(),
                      harness=_FakeHarness(), checkpointer=InMemorySaver())


def test_engine_memory_skills_and_loop_c_are_wired(deps: Any) -> None:
    assert deps.context_engine.knowledge is deps.knowledge_retriever is not None  # SDLC knowledge slot
    assert deps.context_engine.item_summarizer is None and deps.context_summarizer is None  # LLM compression off
    m = deps.memory_manager
    assert isinstance(m.verifier, KnowledgeItemSourceVerifier) and m.profile_overlay is not None
    assert isinstance(deps.adoptions, LoopCAdoptions) and deps.adoptions.loop is deps.loop_c
    assert deps.skill_registry.adoption_check is not None and deps.skill_registry.overlays is deps.adoptions
    assert isinstance(deps.working_memory, WorkingMemory)
    assert isinstance(deps.knowledge_items, InMemoryItemStore)  # notifier stays transparent
    assert deps.llm is not None and deps.attribution_store is not None and deps.loop_c is not None
    assert adoption_grpc.register in registrars()


def test_summarizer_and_sweeper_policy_from_settings(deps: Any) -> None:
    on = build_deps(Settings(llm_mode="fake", context_llm_summarize=True), kg_store=InMemoryKgStore(),
                    memory_store=InMemoryMemoryStore(), harness=_FakeHarness(), checkpointer=InMemorySaver())
    assert on.context_engine.item_summarizer is on.context_summarizer is not None
    sw = start_memory_sweeper(Settings(env="local", memory_sweep_interval_sec=3600, learning_flag_min_injections=7),
                              deps)
    assert sw is not None and sw.flag.enabled and sw.flag.min_injections == 7
    sw.stop()


def test_http_app_mounts_learning_loop_c_lifecycle_and_source_hook(deps: Any) -> None:
    c = TestClient(create_app(deps))
    adm, mem = {"authorization": "Bearer adm"}, {"authorization": "Bearer mem"}
    assert c.get("/v1/learning", headers=mem).status_code == 200
    r = c.get("/v1/loop-c/active", params={"target": "router_weights:default"}, headers=mem)
    assert r.status_code == 200 and r.json() == {"found": False, "target": "router_weights:default"}
    r = c.post("/v1/loop-c/candidates", json={"kind": "prompt", "target": "prompt:qa", "payload": {"text": "x"}},
               headers=adm)
    assert r.status_code == 201 and r.json()["state"] == "proposed"
    assert c.post("/v1/memory:source-changed", json={"kind": "adr", "ref": "ADR-1"}, headers=mem).status_code == 403
    assert c.post("/v1/memory:source-changed", json={"kind": "wiki", "ref": "x"}, headers=adm).status_code == 400
    r = c.post("/v1/memory:source-changed", json={"kind": "spec", "ref": "ki_x", "projectId": "p1"}, headers=adm)
    assert r.status_code == 200 and r.json()["checked"] == 0
    assert c.post("/v1/loop-c/dspy:optimize", json={}, headers=adm).status_code == 503  # disabled by default
