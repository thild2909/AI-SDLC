"""Brownfield: Existing System Specification from the indexed KG (observed only, coverage + unknowns, test evidence)."""
from __future__ import annotations

from pathlib import Path

import pytest
from msn_ai.knowledge.existing_system import existing_system_spec
from msn_ai.knowledge.graph import KnowledgeGraph, NodeObservation
from msn_ai.knowledge.memory_store import InMemoryKgStore
from msn_ai.knowledge.model import KgError
from msn_ai.knowledge.rag.embedder import HashingEmbedder
from msn_ai.knowledge.rag.index import CodeSearchIndex
from msn_ai.knowledge.service import KnowledgeService
from msn_ai.knowledge.vocabulary import AnchorRelation, NodeKind

FX = Path(__file__).parent / "fixtures"


def test_existing_system_spec_from_indexed_repo() -> None:
    ks = KnowledgeService(KnowledgeGraph(InMemoryKgStore()), CodeSearchIndex(HashingEmbedder(64)))
    ks.index_repository("t1", "github.com/acme/ts-app", str(FX / "ts-app"))
    spec = existing_system_spec(ks.kg, "t1", "https://github.com/Acme/ts-app.git")
    assert spec.repository == "github.com/acme/ts-app"
    eps = [e for c in spec.components for e in c.endpoints]
    assert eps, "the fixture exposes HTTP routes"
    e0 = eps[0]
    assert e0.behaviour.startswith(f"WHEN a client sends {e0.method} {e0.path} THE SYSTEM SHALL")
    assert e0.location and not e0.tested
    assert spec.interfaces_section.coverage == "partial" and spec.data_section.coverage == "unknown"
    assert any("no test evidence" in u for u in spec.unknowns) and any("database schema" in u for u in spec.unknowns)

    # test evidence anchored to an endpoint (execution graph) marks it tested
    node = ks.kg.find("t1", kinds=[NodeKind.API_ENDPOINT])[0]
    run = ks.kg.observe("t1", NodeObservation(NodeKind.TEST_RUN, {"ref": "tr-1"})).node
    ks.kg.anchor("t1", run.node_id, node.node_id, AnchorRelation.TESTS)
    again = existing_system_spec(ks.kg, "t1", "github.com/acme/ts-app")
    assert sum(e.tested for c in again.components for e in c.endpoints) == 1


def test_unindexed_repo_is_not_found() -> None:
    kg = KnowledgeGraph(InMemoryKgStore())
    with pytest.raises(KgError):
        existing_system_spec(kg, "t1", "github.com/acme/none")
