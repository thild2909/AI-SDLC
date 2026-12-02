"""Knowledge facade used by the gRPC servicer and by in-process callers (failure attribution, context engine).

Holds the KnowledgeGraph, a per-(tenant, repo) registry of the latest IndexResult (incremental re-index by content
hash), and the hybrid search index. All operations are tenant-scoped.
"""
from __future__ import annotations

import threading
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..core.telemetry import trace_rag_search
from .codeintel.fs import LocalFs, RepoFs
from .codeintel.indexer import IndexResult, index_repository
from .codeintel.ingest import ingest_index
from .codeintel.llms import generate_project_map
from .codeintel.query import CodeIndex
from .graph import EdgeObservation, ImpactHit, KnowledgeGraph, NodeObservation, TraceabilityReport
from .identity import normalize_repo
from .model import KgError, KgNode
from .rag.index import CodeSearchIndex, SearchHit
from .rag.rerank import RagSearchResult, Reranker, rerank_hits, reranker_from_settings
from .vocabulary import AnchorRelation, EdgeRel, EdgeSource, NodeKind

#: Marker placed in SymbolResult.locations when the symbol could not be verified (package source not available).
UNVERIFIED = "unverified:package-source-unavailable"


@dataclass(frozen=True)
class IndexSummary:
    files: int
    symbols: int
    endpoints: int
    dependencies: int
    digest: str
    parsed: int
    reused: int
    chunks_added: int
    chunks_removed: int
    project_map: str


@dataclass(frozen=True)
class SymbolCheck:
    exists: bool | None  # None = could not be verified
    locked_version: str | None
    locations: list[str] = field(default_factory=list)
    package_declared: bool | None = None


@dataclass
class _RepoState:
    root: Path | None
    fs: RepoFs
    result: IndexResult
    code: CodeIndex


class KnowledgeService:
    def __init__(self, kg: KnowledgeGraph, search: CodeSearchIndex, reranker: Reranker | None | str = "settings", *,
                 relevance_threshold: float | None = None, min_term_coverage: float | None = None) -> None:
        from ..core.settings import get_settings

        s = get_settings()
        self.kg = kg
        self.search_index = search
        #: second-stage reranker ("settings" ⇒ MSN_RAG_RERANK_MODE; None ⇒ off)
        self.reranker: Reranker | None = reranker_from_settings(s) if isinstance(reranker, str) else reranker
        self.relevance_threshold = s.rag_relevance_threshold if relevance_threshold is None else relevance_threshold
        self.min_term_coverage = s.rag_min_term_coverage if min_term_coverage is None else min_term_coverage
        self._repos: dict[tuple[str, str], _RepoState] = {}
        self._pkg_cache: dict[tuple[str, str, str], CodeIndex | None] = {}
        self._lock = threading.RLock()

    # ------------------------------------------------------------------ indexing
    def index_repository(self, tenant_id: str, repo_id: str, repo_path: str | None = None, fs: RepoFs | None = None,
                         project_id: str | None = None, commit: str | None = None,
                         service_name: str | None = None) -> IndexSummary:
        if not tenant_id:
            raise KgError("BAD_INPUT", "tenant_id is required")
        if fs is None and not repo_path:
            raise KgError("BAD_INPUT", "repo_path is required")
        root = Path(repo_path) if repo_path else None
        if root is not None and not root.is_dir():
            raise KgError("NOT_FOUND", f"repository path not found: {repo_path}")
        the_fs: RepoFs = fs if fs is not None else LocalFs(root)  # type: ignore[arg-type]
        key = (tenant_id, repo_id)
        prev = self._repos.get(key)
        result = index_repository(the_fs, repo_id, previous=prev.result if prev else None, service_name=service_name)
        ingest_index(self.kg, tenant_id, result, project_id=project_id)
        if commit:
            self.kg.observe(tenant_id, NodeObservation(NodeKind.REPOSITORY, {"repo": normalize_repo(repo_id)},
                                                       project_id, {"indexedCommit": commit}))
        added, removed = self.search_index.index_repository(tenant_id, repo_id, result, the_fs)
        with self._lock:
            self._repos[key] = _RepoState(root, the_fs, result, CodeIndex(result))
        return IndexSummary(
            files=result.stats.files, symbols=sum(len(f.symbols) for f in result.files),
            endpoints=len(result.endpoints), dependencies=sum(len(c.dependencies) for c in result.components),
            digest=result.digest, parsed=result.stats.parsed, reused=result.stats.reused, chunks_added=added,
            chunks_removed=removed, project_map=generate_project_map(result),
        )

    def code_index(self, tenant_id: str, repo_id: str) -> CodeIndex | None:
        st = self._repos.get((tenant_id, repo_id))
        return st.code if st else None

    def project_map(self, tenant_id: str, repo_id: str) -> str | None:
        st = self._repos.get((tenant_id, repo_id))
        return generate_project_map(st.result) if st else None

    # ------------------------------------------------------------------ symbol checks (failure attribution)
    def _package_index(self, tenant_id: str, repo_id: str, package: str) -> CodeIndex | None:
        st = self._repos.get((tenant_id, repo_id))
        if st is None or st.root is None:
            return None
        ck = (tenant_id, repo_id, package)
        if ck in self._pkg_cache:
            return self._pkg_cache[ck]
        idx: CodeIndex | None = None
        for cand in (st.root / "node_modules" / package, st.root / "vendor" / package.lower()):
            if cand.is_dir():
                res = index_repository(LocalFs(cand), package, default_ignores=(".git/", "node_modules/", "test/",
                                                                                 "tests/", "__tests__/"))
                idx = CodeIndex(res)
                break
        self._pkg_cache[ck] = idx
        return idx

    def symbol_check(self, tenant_id: str, repo_id: str, symbol: str, package: str | None = None) -> SymbolCheck:
        st = self._repos.get((tenant_id, repo_id))
        if st is None:
            raise KgError("NOT_FOUND", f"repository {repo_id} is not indexed for this tenant")
        if not package:
            hits = st.code.find_symbols(symbol)
            return SymbolCheck(bool(hits), None, [f"{h.file}:{h.symbol.line}" for h in hits])
        declared, _ = st.code.package_declared(package)
        locked = st.code.lockfile_version(package)
        if not symbol:
            return SymbolCheck(declared, locked, [], declared)
        pidx = self._package_index(tenant_id, repo_id, package)
        if pidx is None:
            return SymbolCheck(None, locked, [UNVERIFIED], declared)
        hits = pidx.find_symbols(symbol, exported_only=True)
        return SymbolCheck(bool(hits), locked, [f"{package}/{h.file}:{h.symbol.line}" for h in hits], declared)

    def lockfile_version(self, tenant_id: str, repo_id: str, package: str, ecosystem: str | None = None) -> str | None:
        st = self._repos.get((tenant_id, repo_id))
        return st.code.lockfile_version(package, ecosystem) if st else None

    # ------------------------------------------------------------------ graph queries
    def _resolve(self, tenant_id: str, kind: str, identity_key: str) -> KgNode:
        n = self.kg.find_by_key(tenant_id, kind, identity_key)
        if n is None:
            raise KgError("NOT_FOUND", f"{kind} {identity_key} not found")
        return n

    def impact(self, tenant_id: str, kind: str, identity_key: str, depth: int = 5,
               kinds: Sequence[str] = ()) -> list[ImpactHit]:
        n = self._resolve(tenant_id, kind, identity_key)
        ks = [NodeKind(k) for k in kinds] if kinds else None
        return self.kg.impact(tenant_id, n.node_id, depth=depth or 5, kinds=ks)

    def traceability(self, tenant_id: str, kind: str, identity_key: str) -> TraceabilityReport:
        return self.kg.traceability(tenant_id, self._resolve(tenant_id, kind, identity_key).node_id)

    def search(self, tenant_id: str, query: str, k: int = 10, kinds: Sequence[str] = ()) -> list[SearchHit]:
        return self.search_with_evidence(tenant_id, query, k, kinds).hits

    @trace_rag_search
    def search_with_evidence(self, tenant_id: str, query: str, k: int = 10, kinds: Sequence[str] = (),
                             task_id: str = "") -> RagSearchResult:
        """Hybrid retrieval over a widened pool → rerank → relevance threshold → evidence-sufficiency check."""
        if not tenant_id:
            raise KgError("BAD_INPUT", "tenant_id is required")
        k = k or 10
        pool = k if self.reranker is None else max(k * 3, k + 10)
        hits = self.search_index.search(tenant_id, query, pool, list(kinds) or None)
        return rerank_hits(query, hits, self.reranker, k, threshold=self.relevance_threshold,
                           min_coverage=self.min_term_coverage, tenant_id=tenant_id, task_id=task_id)

    # ------------------------------------------------------------------ execution evidence graph + anchors
    def record_execution(self, tenant_id: str, payload: Mapping[str, Any]) -> dict[str, int]:
        """Record evidence nodes, evidence edges and anchors to engineering nodes.

        payload = {project_id?, nodes: [{kind, identity, props?, state?}],
                   edges: [{from: {kind, identity}, to: {kind, identity}, rel, source?}],
                   anchors: [{evidence: {kind, identity}, knowledge: {kind, identity | identity_key}, relation}]}
        Edges default to source `agent_observation` (agents may never assert CONTAINS). Engineering nodes referenced by
        anchors must already exist (they come from the code index / humans, not from execution reports).
        """
        project = payload.get("project_id") or None
        counts = {"nodes": 0, "edges": 0, "anchors": 0}

        def ref_node(ref: Mapping[str, Any], create: bool) -> KgNode:
            kind = NodeKind(str(ref.get("kind")))
            if "identity_key" in ref:
                return self._resolve(tenant_id, kind, str(ref["identity_key"]))
            ident = dict(ref.get("identity") or {})
            if create:
                return self.kg.observe(tenant_id, NodeObservation(kind, ident, project)).node
            n = self.kg.resolve(tenant_id, kind, ident)
            if n is None:
                raise KgError("NOT_FOUND", f"{kind.value} {ident} not found")
            return n

        for nd in payload.get("nodes") or []:
            kind = NodeKind(str(nd.get("kind")))
            if kind not in _EVIDENCE_KINDS:
                raise KgError("BAD_INPUT", f"RecordExecution only records evidence nodes, got {kind.value}")
            self.kg.observe(tenant_id, NodeObservation(kind, dict(nd.get("identity") or {}), project,
                                                       dict(nd.get("props") or {}), nd.get("state") or None))
            counts["nodes"] += 1
        for ed in payload.get("edges") or []:
            a, b = ref_node(ed["from"], True), ref_node(ed["to"], True)
            self.kg.relate(tenant_id, EdgeObservation(a.node_id, b.node_id, EdgeRel(str(ed["rel"])),
                                                      EdgeSource(str(ed.get("source") or "agent_observation"))))
            counts["edges"] += 1
        for an in payload.get("anchors") or []:
            ev, kn = ref_node(an["evidence"], True), ref_node(an["knowledge"], False)
            self.kg.anchor(tenant_id, ev.node_id, kn.node_id, AnchorRelation(str(an["relation"])))
            counts["anchors"] += 1
        return counts

    # ------------------------------------------------------------------ requirements (approved spec → engineering graph)
    def record_requirements(self, tenant_id: str, project_id: str | None, spec_id: str,
                            acceptance: Sequence[Mapping[str, Any]]) -> list[KgNode]:
        """Upsert one `requirement` node per acceptance criterion of an APPROVED spec (identity `req:<spec>|<AC-n>`).

        Only called for specs that already passed G1 and approval (tasks run only after that), so a new requirement
        enters as `approved`; an existing `satisfied` requirement is never downgraded by re-recording."""
        out: list[KgNode] = []
        for ac in acceptance:
            ac_id = str(ac.get("ac_id") or "").strip()
            if not spec_id or not ac_id:
                continue
            props = {"statement": str(ac.get("statement") or "")[:1000]}
            res = self.kg.observe(tenant_id, NodeObservation(NodeKind.REQUIREMENT, {"specId": spec_id, "acId": ac_id},
                                                             project_id, props))
            n = res.node
            if n.state == "draft":
                n = self.kg.transition(tenant_id, n.node_id, "approved")
            out.append(n)
        return out

    # ------------------------------------------------------------------ end-to-end traceability (platform projection)
    def record_projection(self, tenant_id: str, payload: Mapping[str, Any]) -> dict[str, int]:
        """Apply a batch projected from platform domain events (projects, backlog, typed requirements, design,
        tests, releases, incidents, feedback). See knowledge/traceability.py."""
        from .traceability import apply_projection

        if not tenant_id:
            raise KgError("BAD_INPUT", "tenant_id is required")
        return apply_projection(self.kg, tenant_id, payload)

    def end_to_end_traceability(self, tenant_id: str, kind: str, identity_key: str) -> dict[str, Any]:
        """Requirements → stories → design → tasks → agent runs → commits → tests → releases → incidents → feedback
        for a project (`project:<id>`) or a work item of any backlog level (`work_item:<id>`), with gaps."""
        from .traceability import end_to_end

        return end_to_end(self.kg, tenant_id, kind, identity_key)

    def requirement_traceability(self, tenant_id: str, spec_id: str, ac_id: str) -> TraceabilityReport:
        """Requirement (AC) → anchored tasks → agent runs → evidence / code changes / failures (two-graph query)."""
        return self.traceability(tenant_id, NodeKind.REQUIREMENT.value, f"req:{spec_id}|{ac_id}")


_EVIDENCE_KINDS = frozenset(k for k in NodeKind if k.value in {
    "work_item", "spec", "task", "plan", "agent_run", "tool_call", "code_change", "test_run", "evidence", "finding",
    "unknown", "hypothesis", "approval", "release", "incident", "failure", "recovery"})
