"""Hybrid RAG over code + docs (docs/04 §10: "BM25 + vector theo symbol-level chunk").

- Chunks: one per symbol (top-level declarations and methods, capped length), one per Markdown section, and a whole-file
  chunk for small parsed files without symbols. Chunk ids derive from (tenant, repo, path, symbol, file hash), so
  re-indexing is incremental: unchanged files keep their nodes, changed/removed files are deleted by ref_doc_id.
- Vector side: LlamaIndex `VectorStoreIndex` (SimpleVectorStore, in-memory) with an `Embedder` adapter.
- Lexical side: BM25 over code-aware tokens.
- Fusion: reciprocal rank fusion in a LlamaIndex `BaseRetriever` (`HybridRetriever`).
- Tenant isolation: one index per tenant (physically separate stores); every query names the tenant.
"""
from __future__ import annotations

import hashlib
import re
import threading
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal

from llama_index.core import VectorStoreIndex
from llama_index.core.retrievers import BaseRetriever
from llama_index.core.schema import NodeWithScore, QueryBundle, TextNode

from ..codeintel.fs import RepoFs
from ..codeintel.indexer import IndexResult
from .bm25 import BM25
from .embedder import Embedder, LlamaIndexEmbedding

ChunkKind = Literal["symbol", "doc", "file"]
MAX_CHUNK_LINES = 120
RRF_K = 60


@dataclass(frozen=True)
class Chunk:
    chunk_id: str
    ref_doc_id: str
    kind: ChunkKind
    repo_id: str
    path: str
    start_line: int
    end_line: int
    text: str
    symbol: str | None = None
    language: str | None = None


@dataclass(frozen=True)
class SearchHit:
    chunk_id: str
    kind: str
    repo_id: str
    path: str
    start_line: int
    end_line: int
    symbol: str | None
    score: float
    text: str
    relevance: float | None = None  # second-stage (reranker) relevance in [0, 1]; None = not reranked

    def to_dict(self) -> dict[str, Any]:
        d: dict[str, Any] = {"chunk_id": self.chunk_id, "kind": self.kind, "repo_id": self.repo_id, "path": self.path,
                             "start_line": self.start_line, "end_line": self.end_line, "symbol": self.symbol or "",
                             "score": round(self.score, 6), "text": self.text}
        if self.relevance is not None:
            d["relevance"] = round(self.relevance, 6)
        return d


def _cid(*parts: object) -> str:
    return hashlib.sha256("\x00".join(map(str, parts)).encode()).hexdigest()[:32]


def chunk_repository(result: IndexResult, fs: RepoFs, repo_id: str, tenant_id: str) -> list[Chunk]:
    chunks: list[Chunk] = []
    for f in result.files:
        ref = f"{tenant_id}:{repo_id}:{f.path}"
        try:
            lines = fs.read_bytes(f.path).decode("utf-8", "replace").split("\n")
        except OSError:
            continue
        if f.language == "markdown":
            heads = [i for i, ln in enumerate(lines) if re.match(r"^#{1,4}\s", ln)] or [0]
            if heads[0] != 0:
                heads = [0, *heads]
            for a, b in zip(heads, [*heads[1:], len(lines)], strict=False):
                body = "\n".join(lines[a:b]).strip()
                if body:
                    chunks.append(Chunk(_cid(ref, a, f.hash), ref, "doc", repo_id, f.path, a + 1, b, body, None,
                                        f.language))
            continue
        if f.symbols:
            for s in f.symbols:
                end = min(s.end_line, s.line + MAX_CHUNK_LINES - 1)
                body = "\n".join(lines[s.line - 1:end])
                header = f"// {f.path} · {s.kind} {s.qualified_name}\n"
                chunks.append(Chunk(_cid(ref, s.qualified_name, s.line, f.hash), ref, "symbol", repo_id, f.path,
                                    s.line, end, header + body, s.qualified_name, f.language))
        elif f.language in ("typescript", "tsx", "javascript", "python", "php", "go", "java") and len(lines) <= 200:
            chunks.append(Chunk(_cid(ref, "file", f.hash), ref, "file", repo_id, f.path, 1, len(lines),
                                "\n".join(lines), None, f.language))
    return chunks


class _TenantIndex:
    def __init__(self, embed: LlamaIndexEmbedding) -> None:
        self.vector = VectorStoreIndex(nodes=[], embed_model=embed)
        self.bm25 = BM25()
        self.chunks: dict[str, Chunk] = {}
        self.refs: dict[str, set[str]] = {}  # ref_doc_id → chunk ids


class HybridRetriever(BaseRetriever):
    """Vector + BM25 fused with reciprocal rank fusion; optional chunk-kind / repo filters."""

    def __init__(self, ti: _TenantIndex, embed: LlamaIndexEmbedding, k: int, kinds: Sequence[str] | None,
                 repo_id: str | None) -> None:
        super().__init__()
        self._ti, self._embed, self._k = ti, embed, k
        self._kinds, self._repo = set(kinds or []), repo_id

    def _allowed(self, c: Chunk) -> bool:
        return (not self._kinds or c.kind in self._kinds) and (self._repo is None or c.repo_id == self._repo)

    def _retrieve(self, query_bundle: QueryBundle) -> list[NodeWithScore]:
        ti = self._ti
        if not ti.chunks:
            return []
        pool = max(self._k * 4, 20)
        allowed = {cid for cid, c in ti.chunks.items() if self._allowed(c)}
        vec = ti.vector.as_retriever(similarity_top_k=min(pool, len(ti.chunks)), embed_model=self._embed)
        vec_ranked = [n.node.node_id for n in vec.retrieve(query_bundle) if n.node.node_id in allowed]
        lex_ranked = [cid for cid, _ in ti.bm25.search(query_bundle.query_str, pool, allowed)]
        fused: dict[str, float] = {}
        for ranked in (vec_ranked, lex_ranked):
            for rank, cid in enumerate(ranked):
                fused[cid] = fused.get(cid, 0.0) + 1.0 / (RRF_K + rank + 1)
        best = sorted(fused.items(), key=lambda x: (-x[1], x[0]))[: self._k]
        return [NodeWithScore(node=TextNode(id_=cid, text=ti.chunks[cid].text), score=s) for cid, s in best]


def _node(tenant_id: str, c: Chunk, embedding: list[float] | None = None) -> TextNode:
    return TextNode(id_=c.chunk_id, text=c.text, embedding=embedding, metadata={
        "tenant_id": tenant_id, "repo_id": c.repo_id, "kind": c.kind, "path": c.path})


class CodeSearchIndex:
    """Per-tenant hybrid index. With a `store` (msn_ai.knowledge.kb.code_store.CodeChunkStore: upsert_chunks /
    delete_chunks / load_tenant) every change is written through BEFORE the in-process index changes, embeddings are
    persisted, and a tenant's index is hydrated from the store on first access. Without a store: in-process only."""

    def __init__(self, embedder: Embedder, store: Any = None) -> None:
        self._embed = LlamaIndexEmbedding(embedder)
        self._tenants: dict[str, _TenantIndex] = {}
        self._lock = threading.RLock()
        self._store = store

    def _ti(self, tenant_id: str) -> _TenantIndex:
        if not tenant_id:
            raise ValueError("tenant_id is required")
        with self._lock:
            if tenant_id not in self._tenants:
                ti = _TenantIndex(self._embed)
                if self._store is not None:
                    self._hydrate(tenant_id, ti)
                self._tenants[tenant_id] = ti
            return self._tenants[tenant_id]

    def _hydrate(self, tenant_id: str, ti: _TenantIndex) -> None:
        rows = self._store.load_tenant(tenant_id)
        if not rows:
            return
        ti.vector.insert_nodes([_node(tenant_id, c, list(e) if e else None) for c, e in rows])
        for c, _ in rows:
            ti.chunks[c.chunk_id] = c
            ti.bm25.add(c.chunk_id, c.text)
            ti.refs.setdefault(c.ref_doc_id, set()).add(c.chunk_id)

    def upsert(self, tenant_id: str, chunks: Sequence[Chunk], repo_id: str | None = None) -> tuple[int, int]:
        """Incremental: (added, removed). With `repo_id`, chunks of that repo absent from `chunks` are removed."""
        ti = self._ti(tenant_id)
        with self._lock:
            new_ids = {c.chunk_id for c in chunks}
            stale = [cid for cid, c in ti.chunks.items() if (repo_id is None or c.repo_id == repo_id)
                     and cid not in new_ids and (repo_id is not None or c.ref_doc_id in {x.ref_doc_id for x in chunks})]
            add = [c for c in chunks if c.chunk_id not in ti.chunks]
            nodes = [_node(tenant_id, c) for c in add]
            if self._store is not None:  # write-through first: a store failure leaves the in-process index unchanged
                from llama_index.core.schema import MetadataMode

                embs = self._embed.get_text_embedding_batch(
                    [n.get_content(metadata_mode=MetadataMode.EMBED) for n in nodes]) if nodes else []
                for n, e in zip(nodes, embs, strict=True):
                    n.embedding = e
                self._store.delete_chunks(tenant_id, stale)
                self._store.upsert_chunks(tenant_id, add, embs)
            for cid in stale:
                c = ti.chunks.pop(cid)
                ti.bm25.remove(cid)
                ti.refs.get(c.ref_doc_id, set()).discard(cid)
                ti.vector.delete_nodes([cid])
            if add:
                ti.vector.insert_nodes(nodes)
                for c in add:
                    ti.chunks[c.chunk_id] = c
                    ti.bm25.add(c.chunk_id, c.text)
                    ti.refs.setdefault(c.ref_doc_id, set()).add(c.chunk_id)
            return len(add), len(stale)

    def index_repository(self, tenant_id: str, repo_id: str, result: IndexResult, fs: RepoFs) -> tuple[int, int]:
        return self.upsert(tenant_id, chunk_repository(result, fs, repo_id, tenant_id), repo_id=repo_id)

    def retriever(self, tenant_id: str, k: int = 10, kinds: Sequence[str] | None = None,
                  repo_id: str | None = None) -> HybridRetriever:
        return HybridRetriever(self._ti(tenant_id), self._embed, k, kinds, repo_id)

    def search(self, tenant_id: str, query: str, k: int = 10, kinds: Sequence[str] | None = None,
               repo_id: str | None = None) -> list[SearchHit]:
        ti = self._ti(tenant_id)
        out: list[SearchHit] = []
        for n in self.retriever(tenant_id, k, kinds, repo_id).retrieve(query):
            c = ti.chunks[n.node.node_id]
            out.append(SearchHit(c.chunk_id, c.kind, c.repo_id, c.path, c.start_line, c.end_line, c.symbol,
                                 float(n.score or 0.0), c.text))
        return out

    def size(self, tenant_id: str) -> int:
        return len(self._ti(tenant_id).chunks)
