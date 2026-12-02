"""SDLC knowledge retrieval for the Context Engine (docs/modules/knowledge.md) — implements
`msn_ai.context.types.KnowledgeProvider`.

Hybrid search over (a) knowledge item versions — the APPROVED version of every live item (status not superseded /
retired), plus the current draft when `include_drafts` — and (b) ingested document chunks (sources with status
`indexed`), restricted to:
  * the tenant (RLS + explicit tenant binding),
  * the actor's project + organization scope (no project ⇒ organization scope only),
  * `domains` ∩ the role's readable domains (RoleDomainAccess; an unknown role reads nothing),
  * `access_roles` (empty = every role).
Ranking: reciprocal rank fusion (k=60) of a vector ranking (pgvector cosine on chunks; cosine of cached embeddings of
item bodies — item_versions carry no embedding column) and a lexical ranking (ts_rank_cd over `simple` tsvectors).
Results are fitted to `token_budget`. Refs: `ki://<item_id>@v<n>` / `ks://<source_id>#<ord>`. Trust: approved item
version → APPROVED, other knowledge → INTERNAL; text matching prompt-injection patterns (core.safety) → UNTRUSTED
(kept, framed as data by the Context Engine).
"""
from __future__ import annotations

import re
import threading
from collections import OrderedDict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Any, Protocol

from psycopg_pool import ConnectionPool

from msn_ai.context.types import KnowledgeSnippet
from msn_ai.core.safety import scan
from msn_ai.core.vocabulary import Trust
from msn_ai.memory.embedding import cosine
from msn_ai.memory.text import Bm25Index, tokenize

from .access import RoleDomainAccess
from .domains import SdlcDomain
from .ingest import EMBED_DIM, InMemorySourceStore, _vec
from .items import InMemoryItemStore, PgStore

RRF_K = 60
_TRUNC = "\n[… truncated to fit the knowledge budget]"


@dataclass(frozen=True)
class SearchScope:
    tenant_id: str
    project_id: str | None
    domains: tuple[str, ...]
    role: str
    include_drafts: bool = False


@dataclass(frozen=True)
class Candidate:
    key: str
    ref: str
    text: str
    sdlc_domain: str
    kb: str
    title: str | None = None
    version: str | None = None
    status: str | None = None
    approved: bool = False
    valid_from: str | None = None


@dataclass(frozen=True)
class Ranked:
    vector: list[Candidate]
    lexical: list[Candidate]
    #: recency order — used when the query has no searchable terms
    recent: list[Candidate]


class KnowledgeSearchBackend(Protocol):
    def rank(self, scope: SearchScope, query: str, vector: list[float], limit: int) -> Ranked: ...


def query_terms(query: str) -> list[str]:
    """Shared tokenizer stems + raw lowercase words (item bodies are matched on raw text, chunks on stems)."""
    raw = [w for w in re.findall(r"[a-z0-9]+", query.lower()) if 2 <= len(w) <= 40]
    return list(dict.fromkeys([*tokenize(query), *raw]))


class _VecCache:
    def __init__(self, embedder: Any, size: int = 5000) -> None:
        self._e, self._size = embedder, size
        self._d: OrderedDict[str, list[float]] = OrderedDict()
        self._lock = threading.Lock()

    def get(self, key: str, text: str) -> list[float]:
        with self._lock:
            v = self._d.get(key)
            if v is not None:
                self._d.move_to_end(key)
                return v
        v = list(self._e.embed([text])[0])
        with self._lock:
            self._d[key] = v
            while len(self._d) > self._size:
                self._d.popitem(last=False)
        return v


def _role_ok(access_roles: Sequence[str], role: str) -> bool:
    return not access_roles or role in access_roles


def _scope_ok(project_id: str | None, scope: SearchScope) -> bool:
    return project_id is None or (scope.project_id is not None and project_id == scope.project_id)


# ================================================================ in-memory backend
class InMemoryKnowledgeBackend:
    """Cosine over embeddings + BM25 (memory.text) over the in-memory item / source stores (tests, offline dev)."""

    def __init__(self, items: InMemoryItemStore, sources: InMemorySourceStore | None, embedder: Any) -> None:
        self.items, self.sources = items, sources
        self._vec = _VecCache(embedder)

    def _candidates(self, scope: SearchScope) -> list[tuple[Candidate, list[float], str]]:
        out: list[tuple[Candidate, list[float], str]] = []
        for it, versions in self.items.all_versions():
            if (it.tenant_id != scope.tenant_id or it.status in ("superseded", "retired")
                    or it.sdlc_domain.value not in scope.domains or not _scope_ok(it.project_id, scope)
                    or not _role_ok(it.access_roles, scope.role)):
                continue
            want = it.current_version if scope.include_drafts else it.approved_version
            v = next((x for x in versions if x.version == want), None)
            if v is None:
                continue
            c = Candidate(key=f"ki:{it.item_id}", ref=f"ki://{it.item_id}@v{v.version}", text=v.body,
                          sdlc_domain=it.sdlc_domain.value, kb=it.kb.value, title=it.title, version=f"v{v.version}",
                          status=it.status, approved=v.version == it.approved_version, valid_from=v.created_at)
            out.append((c, self._vec.get(v.content_hash, f"{it.title}\n{v.body}"), it.updated_at))
        if self.sources is not None:
            for s, ch in self.sources.all_chunks(scope.tenant_id):
                if (s.status != "indexed" or ch.sdlc_domain not in scope.domains or not _scope_ok(ch.project_id, scope)
                        or not _role_ok(ch.access_roles, scope.role)):
                    continue
                c = Candidate(key=f"ks:{ch.chunk_id}", ref=f"ks://{ch.source_id}#{ch.ord}", text=ch.text,
                              sdlc_domain=ch.sdlc_domain, kb=ch.kb, title=s.title, version=f"v{s.version}",
                              status=s.status, valid_from=s.indexed_at)
                out.append((c, list(ch.embedding or ()), s.indexed_at or s.created_at))
        return out

    def rank(self, scope: SearchScope, query: str, vector: list[float], limit: int) -> Ranked:
        cands = self._candidates(scope)
        by_key = {c.key: c for c, _, _ in cands}
        vec = sorted(((cosine(vector, e) if e else 0.0, c.key) for c, e, _ in cands), key=lambda x: (-x[0], x[1]))
        vec_ranked = [by_key[k] for s, k in vec if s > 0][:limit]
        bm = Bm25Index()
        for c, _, _ in cands:
            bm.add(c.key, f"{c.title or ''} {c.text}")
        lex_ranked = [by_key[h.id] for h in bm.search(tokenize(query), limit=limit)]
        recent = [c for c, _, ts in sorted(cands, key=lambda x: (x[2] or "", x[0].key), reverse=True)][:limit]
        return Ranked(vec_ranked, lex_ranked, recent)


# ================================================================ PostgreSQL backend
class PgKnowledgeBackend(PgStore):
    """pgvector cosine + ts_rank_cd on knowledge.chunks; items scored in SQL (ts_rank_cd on the version body) and by
    cosine of cached body embeddings (bounded candidate pool per query)."""

    def __init__(self, pool: ConnectionPool | None = None, *, embedder: Any = None, item_pool: int = 400) -> None:
        super().__init__(pool)
        from msn_ai.memory.embedding import HashingEmbedder

        self._vec = _VecCache(embedder or HashingEmbedder(EMBED_DIM))
        self.item_pool = item_pool

    @staticmethod
    def _filters(alias: str, scope: SearchScope, p: dict[str, Any]) -> str:
        p.update({"tenant": scope.tenant_id, "domains": list(scope.domains), "role": scope.role,
                  "project": scope.project_id})
        proj = (f"({alias}.project_id = %(project)s OR {alias}.project_id IS NULL)" if scope.project_id is not None
                else f"{alias}.project_id IS NULL")
        return (f"{alias}.tenant_id = %(tenant)s AND {alias}.sdlc_domain = ANY(%(domains)s::text[]) AND {proj} "
                f"AND (cardinality({alias}.access_roles) = 0 OR %(role)s = ANY({alias}.access_roles))")

    def rank(self, scope: SearchScope, query: str, vector: list[float], limit: int) -> Ranked:
        terms = [t for t in query_terms(query) if t.isascii() and t.isalnum()]
        tsq = " | ".join(terms)
        stems = " | ".join(t for t in tokenize(query) if t.isascii() and t.isalnum())
        p: dict[str, Any] = {"q": tsq or "zzzznomatch", "drafts": scope.include_drafts, "ipool": self.item_pool,
                             "limit": max(1, int(limit))}
        wi = self._filters("i", scope, p)
        wc = self._filters("c", scope, p)
        has_vec = len(vector) == EMBED_DIM and any(x != 0 for x in vector)
        p["vec"] = _vec(vector) if has_vec else None
        p["stems"] = stems or "zzzznomatch"
        with self._tx(scope.tenant_id) as conn:
            items = self._q(conn, f"""
                SELECT i.item_id, i.title, i.sdlc_domain, i.kb, i.status, i.approved_version, v.version, v.body,
                       v.content_hash, v.created_at, i.updated_at,
                       ts_rank_cd(to_tsvector('simple', i.title || ' ' || v.body), to_tsquery('simple', %(q)s)) AS lex
                FROM knowledge.items i
                JOIN knowledge.item_versions v ON v.tenant_id = i.tenant_id AND v.item_id = i.item_id
                 AND v.version = CASE WHEN %(drafts)s THEN i.current_version ELSE i.approved_version END
                WHERE {wi} AND i.status NOT IN ('superseded', 'retired')
                ORDER BY lex DESC, i.updated_at DESC, i.item_id LIMIT %(ipool)s""", p)
            chunk_cols = ("c.chunk_id, c.source_id, c.ord, c.text, c.sdlc_domain, c.kb, s.title, s.version, s.status, "
                          "s.indexed_at")
            join = ("FROM knowledge.chunks c JOIN knowledge.sources s ON s.tenant_id = c.tenant_id "
                    "AND s.source_id = c.source_id AND s.status = 'indexed'")
            vec_rows = self._q(conn, f"""SELECT {chunk_cols}, 1 - (c.embedding <=> %(vec)s::vector) AS score {join}
                WHERE {wc} AND c.embedding IS NOT NULL ORDER BY c.embedding <=> %(vec)s::vector, c.chunk_id
                LIMIT %(limit)s""", p) if has_vec else []
            lex_rows = self._q(conn, f"""SELECT {chunk_cols},
                    ts_rank_cd(c.tsv, to_tsquery('simple', %(stems)s)) AS score {join}
                WHERE {wc} AND c.tsv @@ to_tsquery('simple', %(stems)s)
                ORDER BY score DESC, c.chunk_id LIMIT %(limit)s""", p) if stems else []
            recent_rows = [] if terms else self._q(conn, f"""SELECT {chunk_cols} {join} WHERE {wc}
                ORDER BY s.indexed_at DESC NULLS LAST, c.ord LIMIT %(limit)s""", p)

        def item_cand(r: dict[str, Any]) -> Candidate:
            from .items import _iso

            return Candidate(key=f"ki:{r['item_id']}", ref=f"ki://{r['item_id']}@v{r['version']}", text=r["body"],
                             sdlc_domain=r["sdlc_domain"], kb=r["kb"], title=r["title"], version=f"v{r['version']}",
                             status=r["status"], approved=r["version"] == r["approved_version"],
                             valid_from=_iso(r["created_at"]))

        def chunk_cand(r: dict[str, Any]) -> Candidate:
            from .ingest import _iso

            return Candidate(key=f"ks:{r['chunk_id']}", ref=f"ks://{r['source_id']}#{r['ord']}", text=r["text"],
                             sdlc_domain=r["sdlc_domain"], kb=r["kb"], title=r["title"], version=f"v{r['version']}",
                             status=r["status"], valid_from=_iso(r["indexed_at"]))

        icands = [(item_cand(r), r) for r in items]
        item_lex = [c for c, r in icands if float(r["lex"] or 0) > 0]
        item_vec: list[tuple[float, Candidate]] = []
        if has_vec:
            for c, r in icands:
                s = cosine(vector, self._vec.get(r["content_hash"], f"{r['title']}\n{r['body']}"))
                if s > 0:
                    item_vec.append((s, c))
        vec_scored = [(s, c) for s, c in item_vec] + [(float(r["score"] or 0), chunk_cand(r)) for r in vec_rows]
        vec_scored.sort(key=lambda x: (-x[0], x[1].key))
        lex_chunks = [chunk_cand(r) for r in lex_rows]
        # merge the two lexical rankings by their own order (interleave keeps both sources represented)
        lex: list[Candidate] = []
        for pair in zip(item_lex, lex_chunks, strict=False):
            lex.extend(pair)
        lex.extend(item_lex[len(lex_chunks):] if len(item_lex) > len(lex_chunks) else lex_chunks[len(item_lex):])
        recent = sorted((c for c, _ in icands), key=lambda c: (c.valid_from or "", c.key), reverse=True)
        recent += [chunk_cand(r) for r in recent_rows]
        return Ranked([c for s, c in vec_scored if s > 0][:limit], lex[:limit], recent[:limit])


# ================================================================ provider
class KnowledgeRetriever:
    """`KnowledgeProvider` for the Context Engine (and the /v1/knowledge/search debug route)."""

    def __init__(self, backend: KnowledgeSearchBackend, access: RoleDomainAccess, embedder: Any = None, *,
                 include_drafts: bool = False, estimator: Any = None, pool_size: int = 40) -> None:
        from msn_ai.context.tokens import DEFAULT_HEURISTIC
        from msn_ai.memory.embedding import HashingEmbedder

        self.backend, self.access = backend, access
        self.embedder = embedder or HashingEmbedder(EMBED_DIM)
        self.include_drafts = include_drafts
        self.estimator = estimator or DEFAULT_HEURISTIC
        self.pool_size = pool_size

    @classmethod
    def in_memory(cls, items: InMemoryItemStore, sources: InMemorySourceStore | None, access: RoleDomainAccess,
                  embedder: Any = None, **kw: Any) -> KnowledgeRetriever:
        from msn_ai.memory.embedding import HashingEmbedder

        e = embedder or HashingEmbedder(EMBED_DIM)
        return cls(InMemoryKnowledgeBackend(items, sources, e), access, e, **kw)

    @classmethod
    def postgres(cls, access: RoleDomainAccess, embedder: Any = None, pool: ConnectionPool | None = None,
                 **kw: Any) -> KnowledgeRetriever:
        from msn_ai.memory.embedding import HashingEmbedder

        e = embedder or HashingEmbedder(EMBED_DIM)
        return cls(PgKnowledgeBackend(pool, embedder=e), access, e, **kw)

    # --- KnowledgeProvider ---------------------------------------------------------------------------------------
    def readable_domains(self, *, tenant_id: str, role: Any) -> list[str]:
        return sorted(d.value for d in self.access.readable(tenant_id, role))

    def search(self, *, actor: Any, role: Any, domains: list[str], query: str, token_budget: int,
               include_drafts: bool | None = None) -> list[KnowledgeSnippet]:
        if token_budget <= 0:
            return []
        role_s = str(getattr(role, "value", role))
        readable = set(self.readable_domains(tenant_id=actor.tenant_id, role=role_s))
        want = tuple(sorted({str(getattr(d, "value", d)) for d in domains} & readable
                            & {d.value for d in SdlcDomain}))
        if not want:
            return []
        scope = SearchScope(actor.tenant_id, actor.project_id, want, role_s,
                            self.include_drafts if include_drafts is None else include_drafts)
        q = (query or "").strip()
        vector = list(self.embedder.embed([q])[0]) if q else []
        ranked = self.backend.rank(scope, q, vector, self.pool_size)
        return self._fit(self._fuse(ranked, bool(query_terms(q))), token_budget)

    @staticmethod
    def _fuse(r: Ranked, has_terms: bool) -> list[tuple[float, Candidate]]:
        lists: Iterable[list[Candidate]] = (r.vector, r.lexical) if has_terms else (r.recent,)
        fused: dict[str, float] = {}
        by: dict[str, Candidate] = {}
        for ranked in lists:
            for rank, c in enumerate(ranked):
                fused[c.key] = fused.get(c.key, 0.0) + 1.0 / (RRF_K + rank + 1)
                by.setdefault(c.key, c)
        if not fused:
            return []
        top = max(fused.values())
        return sorted(((s / top, by[k]) for k, s in fused.items()), key=lambda x: (-x[0], x[1].key))

    def _fit(self, scored: list[tuple[float, Candidate]], budget: int) -> list[KnowledgeSnippet]:
        out: list[KnowledgeSnippet] = []
        used = 0
        for score, c in scored:
            text = c.text
            n = self.estimator.estimate(text)
            if used + n > budget:
                room = budget - used
                if out or room < 64:
                    continue  # try a smaller one
                cut = max(0, room * 4 - len(_TRUNC))  # the best hit, truncated to the room left
                while True:
                    text = c.text[:cut].rstrip() + _TRUNC
                    n = self.estimator.estimate(text)
                    if n <= room or cut == 0:
                        break
                    cut = max(0, cut - max(8, (n - room) * 4))
            used += n
            flagged = scan(text).flagged()
            trust = Trust.UNTRUSTED if flagged else Trust.APPROVED if c.approved else Trust.INTERNAL
            out.append(KnowledgeSnippet(ref=c.ref, text=text, sdlc_domain=c.sdlc_domain, kb=c.kb, title=c.title,
                                        version=c.version, score=round(score, 6), trust=trust, status=c.status,
                                        valid_from=c.valid_from))
            if used >= budget:
                break
        return out


__all__ = ["Candidate", "InMemoryKnowledgeBackend", "KnowledgeRetriever", "KnowledgeSearchBackend",
           "PgKnowledgeBackend", "Ranked", "SearchScope", "query_terms"]
