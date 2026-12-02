# ruff: noqa: F811 - pytest fixtures imported from kbfx are re-bound as test parameters
"""PostgreSQL-only guarantees of the knowledge plane (migration 0050): RLS isolation, immutable versions, cyclic
traversal, persistence of chunks / code chunks."""
from __future__ import annotations

from collections.abc import Callable
from typing import Any

import psycopg
import pytest
from kbfx import new_tenant, pg_pool  # noqa: F401 - pytest fixtures (see kbfx.py)

from msn_ai.core.db import tenant_tx
from msn_ai.core.vocabulary import AgentRole
from msn_ai.knowledge.kb.access import PgRoleDomainAccess
from msn_ai.knowledge.kb.code_store import PgCodeChunkStore
from msn_ai.knowledge.kb.domains import ItemType, SdlcDomain
from msn_ai.knowledge.kb.ingest import DocumentIngestor, IngestRequest, PgSourceStore
from msn_ai.knowledge.kb.items import ItemFilter, NewItem, PgItemStore
from msn_ai.knowledge.kb.retrieval import KnowledgeRetriever
from msn_ai.knowledge.rag.index import Chunk
from msn_ai.memory.types import MemoryActor

pytestmark = pytest.mark.integration


def test_rls_isolates_tenants(pg_pool: Any, new_tenant: Callable[[], str]) -> None:
    a, b = new_tenant(), new_tenant()
    items = PgItemStore(pg_pool)
    it = items.create(a, NewItem(item_type=ItemType.BUSINESS_RULE, item_key="BR", title="Refund", project_id="p1",
                                 content={"statement": "Refunds within 30 days"}), "user:a")
    items.approve(a, it.item_id, "user:a")
    items.add_relation(a, it.ref, "req:R1", "documents", "user:a")
    src = DocumentIngestor(PgSourceStore(pg_pool)).ingest(IngestRequest(
        tenant_id=a, title="Handbook", data=b"Refunds within 30 days", content_type="text/plain",
        sdlc_domain=SdlcDomain.BUSINESS, project_id="p1", created_by="user:a")).source
    PgCodeChunkStore(pg_pool).upsert_chunks(a, [Chunk("c1", "r", "file", "repo", "a.py", 1, 2, "def refund(): ...")])

    # tenant B sees nothing of A — even when it asks by id
    assert items.get(b, it.item_id) is None and items.list_items(b, ItemFilter()) == []
    assert items.history(b, it.item_id) == [] and items.relations(b) == []
    assert items.traverse(b, it.ref) == []
    assert PgSourceStore(pg_pool).get_source(b, src.source_id) is None
    assert PgCodeChunkStore(pg_pool).load_tenant(b) == []
    r = KnowledgeRetriever.postgres(PgRoleDomainAccess(pg_pool), pool=pg_pool)
    actor_b = MemoryActor(tenant_id=b, project_id="p1", principal="agent:ba", role=AgentRole.BA)
    assert r.search(actor=actor_b, role="ba", domains=["business"], query="refund", token_budget=2000) == []
    actor_a = actor_b.model_copy(update={"tenant_id": a})
    assert len(r.search(actor=actor_a, role="ba", domains=["business"], query="refund", token_budget=2000)) == 2

    # RLS itself (not just the WHERE clause): a raw query under tenant B's context returns no rows of A
    with tenant_tx(b, pg_pool) as conn:
        for table in ("items", "item_versions", "relations", "sources", "chunks", "code_chunks"):
            n = conn.execute(f"SELECT count(*) AS n FROM knowledge.{table} WHERE tenant_id = %s",  # type: ignore[arg-type]
                             (a,)).fetchone()
            assert n is not None and n["n"] == 0, table  # type: ignore[call-overload]
    # and a write into another tenant is rejected by WITH CHECK
    with pytest.raises(psycopg.errors.InsufficientPrivilege), tenant_tx(b, pg_pool) as conn:
        conn.execute("INSERT INTO knowledge.relations (tenant_id, from_ref, to_ref, relation, created_by) "
                     "VALUES (%s, 'ki:x', 'ki:y', 'references', 'x')", (a,))


def test_item_versions_are_immutable_for_the_app_role(pg_pool: Any, new_tenant: Callable[[], str]) -> None:
    t = new_tenant()
    items = PgItemStore(pg_pool)
    it = items.create(t, NewItem(item_type=ItemType.BUSINESS_RULE, item_key="BR", title="R", project_id="p1",
                                 content={"statement": "s"}), "user:a")
    with pytest.raises(psycopg.errors.InsufficientPrivilege), tenant_tx(t, pg_pool) as conn:
        conn.execute("UPDATE knowledge.item_versions SET body = 'tampered' WHERE tenant_id = %s AND item_id = %s",
                     (t, it.item_id))
    assert items.get_version(t, it.item_id).body != "tampered"  # type: ignore[union-attr]


def test_recursive_traversal_terminates_on_cycles(pg_pool: Any, new_tenant: Callable[[], str]) -> None:
    t = new_tenant()
    items = PgItemStore(pg_pool)
    for f, to in (("ki:a", "ki:b"), ("ki:b", "ki:c"), ("ki:c", "ki:a"), ("ki:c", "ki:d")):
        items.add_relation(t, f, to, "references", "user:a")
    hits = items.traverse(t, "ki:a", depth=6)
    assert [(h.ref, h.depth) for h in hits] == [("ki:b", 1), ("ki:c", 2), ("ki:d", 3)]
    both = items.traverse(t, "ki:d", direction="both", depth=2)
    assert [(h.ref, h.depth) for h in both] == [("ki:c", 1), ("ki:a", 2), ("ki:b", 2)]


def test_reingest_replaces_chunks_in_postgres(pg_pool: Any, new_tenant: Callable[[], str]) -> None:
    t = new_tenant()
    store = PgSourceStore(pg_pool)
    ing = DocumentIngestor(store)

    def go(data: bytes) -> Any:
        return ing.ingest(IngestRequest(tenant_id=t, title="Runbook", data=data, content_type="text/markdown",
                                        sdlc_domain=SdlcDomain.OPERATIONAL, created_by="user:ops"))

    s1 = go(b"# Restart\n\nScale the worker to zero.").source
    assert s1.kb.value == "organization" and s1.status == "indexed" and s1.indexed_at
    assert go(b"# Restart\n\nScale the worker to zero.").unchanged
    s2 = go(b"# Restart\n\nDrain the queue first.\n\n" + b"word " * 1500).source
    assert s2.version == 2 and s2.chunk_count >= 2
    chunks = store.chunks(t, s1.source_id)
    assert len(chunks) == s2.chunk_count and all(c.embedding and len(c.embedding) == 256 for c in chunks)
    assert not any("zero" in c.text for c in chunks)
    with tenant_tx(t, pg_pool) as conn:
        row = conn.execute("SELECT count(*) AS n FROM knowledge.chunks WHERE tenant_id = %s AND tsv @@ "
                           "to_tsquery('simple', 'drain')", (t,)).fetchone()
    assert row is not None and row["n"] >= 1  # type: ignore[call-overload]
