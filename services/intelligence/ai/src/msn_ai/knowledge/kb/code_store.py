"""Persistent backing store for the code-search RAG index (docs/modules/knowledge.md; knowledge.code_chunks, migration
0050). `knowledge.rag.index.CodeSearchIndex(embedder, store=...)` writes through on upsert / removal and lazily hydrates
a tenant's in-process index from here on first access, so a restarted AI service does not need to re-index every
repository. Embeddings are persisted (vector(256)) and re-used on hydrate (no re-embedding); a chunk whose embedding
has another dimension is stored without one and re-embedded on load.
"""
from __future__ import annotations

import threading
from collections.abc import Sequence
from typing import Protocol

from msn_ai.memory.text import tokenize

from ..rag.index import Chunk
from .ingest import EMBED_DIM, _vec, parse_vector
from .items import PgStore


class CodeChunkStore(Protocol):
    def upsert_chunks(self, tenant_id: str, chunks: Sequence[Chunk],
                      embeddings: Sequence[Sequence[float] | None] | None = None) -> None: ...

    def delete_chunks(self, tenant_id: str, chunk_ids: Sequence[str]) -> None: ...

    def load_tenant(self, tenant_id: str) -> list[tuple[Chunk, list[float] | None]]: ...


class InMemoryCodeChunkStore:
    def __init__(self) -> None:
        self._d: dict[str, dict[str, tuple[Chunk, list[float] | None]]] = {}
        self._lock = threading.Lock()

    def upsert_chunks(self, tenant_id: str, chunks: Sequence[Chunk],
                      embeddings: Sequence[Sequence[float] | None] | None = None) -> None:
        embs = list(embeddings) if embeddings is not None else [None] * len(chunks)
        with self._lock:
            t = self._d.setdefault(tenant_id, {})
            for c, e in zip(chunks, embs, strict=True):
                t[c.chunk_id] = (c, list(e) if e is not None else None)

    def delete_chunks(self, tenant_id: str, chunk_ids: Sequence[str]) -> None:
        with self._lock:
            t = self._d.get(tenant_id, {})
            for cid in chunk_ids:
                t.pop(cid, None)

    def load_tenant(self, tenant_id: str) -> list[tuple[Chunk, list[float] | None]]:
        with self._lock:
            return sorted(self._d.get(tenant_id, {}).values(), key=lambda x: x[0].chunk_id)


class PgCodeChunkStore(PgStore):
    """knowledge.code_chunks under RLS (tenant_tx)."""

    def upsert_chunks(self, tenant_id: str, chunks: Sequence[Chunk],
                      embeddings: Sequence[Sequence[float] | None] | None = None) -> None:
        if not chunks:
            return
        embs = list(embeddings) if embeddings is not None else [None] * len(chunks)
        rows = [(tenant_id, c.chunk_id, c.repo_id, c.ref_doc_id, c.path, c.kind, c.symbol, c.start_line, c.end_line,
                 c.language, c.text, _vec(e) if e is not None and len(e) == EMBED_DIM else None,
                 " ".join(tokenize(f"{c.path} {c.symbol or ''} {c.text}")))
                for c, e in zip(chunks, embs, strict=True)]
        with self._tx(tenant_id) as conn, conn.cursor() as cur:
            cur.executemany("""INSERT INTO knowledge.code_chunks (tenant_id, chunk_id, repo_id, ref_doc_id, path, kind,
                symbol, start_line, end_line, language, text, embedding, tsv)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::vector, to_tsvector('simple', %s))
                ON CONFLICT (tenant_id, chunk_id) DO UPDATE SET repo_id = EXCLUDED.repo_id,
                  ref_doc_id = EXCLUDED.ref_doc_id, path = EXCLUDED.path, kind = EXCLUDED.kind,
                  symbol = EXCLUDED.symbol, start_line = EXCLUDED.start_line, end_line = EXCLUDED.end_line,
                  language = EXCLUDED.language, text = EXCLUDED.text, embedding = EXCLUDED.embedding,
                  tsv = EXCLUDED.tsv, indexed_at = now()""", rows)

    def delete_chunks(self, tenant_id: str, chunk_ids: Sequence[str]) -> None:
        if chunk_ids:
            self._read(tenant_id, "DELETE FROM knowledge.code_chunks WHERE tenant_id = %s AND chunk_id = ANY(%s::text[])",
                       (tenant_id, list(chunk_ids)))

    def load_tenant(self, tenant_id: str) -> list[tuple[Chunk, list[float] | None]]:
        rows = self._read(tenant_id, """SELECT chunk_id, ref_doc_id, kind, repo_id, path, start_line, end_line, text,
            symbol, language, embedding::text AS embedding FROM knowledge.code_chunks WHERE tenant_id = %s
            ORDER BY chunk_id""", (tenant_id,))
        out: list[tuple[Chunk, list[float] | None]] = []
        for r in rows:
            emb = parse_vector(r["embedding"])
            out.append((Chunk(r["chunk_id"], r["ref_doc_id"], r["kind"], r["repo_id"], r["path"], int(r["start_line"]),
                              int(r["end_line"]), r["text"], r["symbol"], r["language"]),
                        list(emb) if emb is not None else None))
        return out

    def purge_tenant(self, tenant_id: str) -> None:
        self._read(tenant_id, "DELETE FROM knowledge.code_chunks WHERE tenant_id = %s", (tenant_id,))


__all__ = ["CodeChunkStore", "InMemoryCodeChunkStore", "PgCodeChunkStore"]
