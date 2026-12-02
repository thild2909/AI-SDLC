# ruff: noqa: F811 - pytest fixtures imported from kbfx are re-bound as test parameters
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import pytest
from kbfx import new_tenant, pg_pool  # noqa: F401 - pytest fixtures (see kbfx.py)

from msn_ai.context.types import GraphFact as CtxFact
from msn_ai.knowledge.kb.domains import SdlcDomain, default_readable
from msn_ai.knowledge.kb.kg_filter import (
    RoleFilteredGraphProvider,
    filter_facts,
    filter_nodes,
    node_domain,
    pg_node_domains,
)


@dataclass
class Fact:
    from_id: str
    from_kind: str
    to_id: str
    to_kind: str
    text: str = ""


def test_node_domain_resolution() -> None:
    assert node_domain({"kind": "adr"}) is SdlcDomain.ARCHITECTURE
    assert node_domain({"kind": "adr", "sdlc_domain": "security"}) is SdlcDomain.SECURITY
    assert node_domain({"kind": "module", "props": {"sdlc_domain": "data"}}) is SdlcDomain.DATA
    assert node_domain({"kind": "tool_call"}) is None


def test_filter_nodes_by_role() -> None:
    nodes = [{"id": 1, "kind": "adr"}, {"id": 2, "kind": "module"}, {"id": 3, "kind": "incident"},
             {"id": 4, "kind": "tool_call"}]
    dev = default_readable("developer")
    assert [n["id"] for n in filter_nodes(nodes, dev)] == [1, 2, 4]
    assert [n["id"] for n in filter_nodes(nodes, dev, keep_unclassified=False)] == [1, 2]
    assert [n["id"] for n in filter_nodes(nodes, ["operational"])] == [3, 4]


def test_filter_facts_drops_facts_touching_an_unreadable_end() -> None:
    facts = [Fact("a", "requirement", "b", "test_run"), Fact("a", "requirement", "c", "adr")]
    qa = default_readable("qa")  # requirement, product, testing, codebase, security
    assert filter_facts(facts, qa) == [facts[0]]
    ctx = [CtxFact(text="x", from_id="n1", to_id="n2"), CtxFact(text="y", from_id="n1", to_id="n3")]
    lookup = {"n1": "requirement", "n2": "testing", "n3": "operational"}
    assert filter_facts(ctx, qa, domain_of=lookup) == [ctx[0]]
    assert filter_facts(ctx, qa, domain_of=lookup.get) == [ctx[0]]


def test_role_filtered_provider() -> None:
    class Inner:
        def neighbors(self, node_id: str, rels: list[str] | None, depth: int) -> list[Fact]:
            return [Fact(node_id, "spec", "x", "incident"), Fact(node_id, "spec", "y", "requirement")]

    p = RoleFilteredGraphProvider(Inner(), default_readable("ba"))
    assert [f.to_id for f in p.neighbors("s", None, 1)] == ["y"]


@pytest.mark.integration
def test_pg_kg_store_writes_sdlc_domain(pg_pool: Any, new_tenant: Callable[[], str]) -> None:
    from msn_ai.knowledge.model import KgNode
    from msn_ai.knowledge.pg_store import PgKgStore
    from msn_ai.knowledge.vocabulary import KgGraph, NodeKind

    t = new_tenant()
    store = PgKgStore(pg_pool)
    ts = "2026-01-01T00:00:00.000Z"
    for nid, kind in (("n_adr", NodeKind("adr")), ("n_mod", NodeKind("module"))):
        assert store.insert_node(KgNode(node_id=nid, tenant_id=t, graph=KgGraph("engineering"), kind=kind,
                                        identity_key=f"{nid}-key", valid_from=ts, created_at=ts, updated_at=ts))
    assert pg_node_domains(t, ["n_adr", "n_mod", "missing"], pg_pool) == {"n_adr": "architecture", "n_mod": "codebase"}
    from msn_ai.core.db import tenant_tx

    with tenant_tx(t, pg_pool) as conn:
        rows = conn.execute("SELECT node_id, sdlc_domain FROM kg.nodes WHERE tenant_id = %s ORDER BY node_id",
                            (t,)).fetchall()
    assert [(r["node_id"], r["sdlc_domain"]) for r in rows] == [("n_adr", "architecture"), ("n_mod", "codebase")]  # type: ignore[call-overload]
