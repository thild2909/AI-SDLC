# ruff: noqa: F811 - pytest fixtures imported from kbfx are re-bound as test parameters
from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest
from kbfx import new_tenant, pg_pool  # noqa: F401 - pytest fixtures (see kbfx.py)

from msn_ai.knowledge.kb.code_store import InMemoryCodeChunkStore, PgCodeChunkStore
from msn_ai.knowledge.rag.embedder import HashingEmbedder
from msn_ai.knowledge.rag.index import Chunk, CodeSearchIndex


def chunks(repo: str = "r1") -> list[Chunk]:
    return [
        Chunk("c1", f"t:{repo}:src/pay.ts", "symbol", repo, "src/pay.ts", 1, 10,
              "export function refundPayment(id: string) { return gateway.refund(id) }", "refundPayment", "typescript"),
        Chunk("c2", f"t:{repo}:src/cart.ts", "symbol", repo, "src/cart.ts", 1, 8,
              "export function addToCart(item: Item) { cart.push(item) }", "addToCart", "typescript"),
        Chunk("c3", f"t:{repo}:README.md", "doc", repo, "README.md", 1, 3, "# Payments\nRefunds go through the gateway",
              None, "markdown"),
    ]


@pytest.fixture(params=["memory", pytest.param("postgres", marks=pytest.mark.integration)])
def store(request: pytest.FixtureRequest) -> Any:
    if request.param == "memory":
        return InMemoryCodeChunkStore()
    return PgCodeChunkStore(request.getfixturevalue("pg_pool"))


def test_write_through_and_hydrate(store: Any, new_tenant: Callable[[], str]) -> None:
    t = new_tenant()
    emb = HashingEmbedder(256)
    idx = CodeSearchIndex(emb, store=store)
    assert idx.upsert(t, chunks(), repo_id="r1") == (3, 0)
    persisted = store.load_tenant(t)
    assert sorted(c.chunk_id for c, _ in persisted) == ["c1", "c2", "c3"]
    assert all(e is not None and len(e) == 256 for _, e in persisted)
    before = [(h.chunk_id, round(h.score, 6)) for h in idx.search(t, "refund payment", k=3)]

    fresh = CodeSearchIndex(emb, store=store)  # "restarted service": hydrates lazily, no re-index
    assert fresh.size(t) == 3
    after = [(h.chunk_id, round(h.score, 6)) for h in fresh.search(t, "refund payment", k=3)]
    assert after == before and after[0][0] == "c1"

    # incremental re-index removes stale chunks from the store too
    assert fresh.upsert(t, chunks()[:2], repo_id="r1") == (0, 1)
    assert sorted(c.chunk_id for c, _ in store.load_tenant(t)) == ["c1", "c2"]


def test_store_failure_leaves_index_unchanged() -> None:
    class Broken(InMemoryCodeChunkStore):
        def upsert_chunks(self, *a: Any, **k: Any) -> None:
            raise RuntimeError("db down")

    idx = CodeSearchIndex(HashingEmbedder(256), store=Broken())
    with pytest.raises(RuntimeError):
        idx.upsert("t1", chunks())
    assert idx.size("t1") == 0


def test_without_store_behaviour_is_unchanged() -> None:
    idx = CodeSearchIndex(HashingEmbedder(256))
    assert idx.upsert("t1", chunks()) == (3, 0)
    assert idx.search("t1", "add item to cart", k=1)[0].chunk_id == "c2"
    assert idx.size("t2") == 0
