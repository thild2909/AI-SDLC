"""Map an IndexResult into the Engineering Knowledge Graph (docs/04 §10).

Nodes: repository, component (one per manifest dir), module (one per directory), dependency (locked version when known),
api_endpoint. Edges: `repository CONTAINS component`, `component|repository CONTAINS module`, `module DEPENDS_ON module`
(import graph), `component DEPENDS_ON dependency` (manifest), `module DEPENDS_ON dependency` (it imports the package),
`component EXPOSES api_endpoint`, `api_endpoint DEPENDS_ON module`.
Identity is computed by the KG, so re-ingesting is idempotent; entities/managed edges that disappeared get their validity
window closed (history kept, nothing deleted).
"""
from __future__ import annotations

from dataclasses import dataclass, field

from ..graph import EdgeObservation, KnowledgeGraph, NodeObservation
from ..identity import normalize_package_name, normalize_repo
from ..model import KgNode
from ..vocabulary import EdgeRel, EdgeSource, NodeKind
from .indexer import IndexResult

INGESTED_BY = "code-intel"
_MANAGED_RELS = (EdgeRel.CONTAINS, EdgeRel.DEPENDS_ON, EdgeRel.EXPOSES)
_MANAGED_SOURCES = frozenset({EdgeSource.CODE_INDEX, EdgeSource.MANIFEST})


@dataclass
class IngestSummary:
    created: int = 0
    updated: int = 0
    unchanged: int = 0
    edges: int = 0
    expired_nodes: int = 0
    expired_edges: int = 0
    repository: str = ""
    components: dict[str, str] = field(default_factory=dict)
    modules: dict[str, str] = field(default_factory=dict)
    dependencies: dict[str, str] = field(default_factory=dict)
    endpoints: dict[str, str] = field(default_factory=dict)


def ingest_index(kg: KnowledgeGraph, tenant_id: str, r: IndexResult, project_id: str | None = None,
                 at: str | None = None) -> IngestSummary:
    repo = normalize_repo(r.repo)
    s = IngestSummary()
    observed: set[tuple[str, EdgeRel, str]] = set()

    def observe(kind: NodeKind, identity: dict[str, object], props: dict[str, object]) -> KgNode:
        res = kg.observe(tenant_id, NodeObservation(kind, identity, project_id, {**props, "ingestedBy": INGESTED_BY},
                                                    observed_at=at))
        if res.created:
            s.created += 1
        elif res.changed:
            s.updated += 1
        else:
            s.unchanged += 1
        return res.node

    def relate(a: str, rel: EdgeRel, b: str, src: EdgeSource) -> None:
        if a == b:
            return
        kg.relate(tenant_id, EdgeObservation(a, b, rel, src, at))
        observed.add((a, rel, b))
        s.edges += 1

    repo_node = observe(NodeKind.REPOSITORY, {"repo": repo}, {"indexDigest": r.digest, "files": r.stats.files})
    s.repository = repo_node.node_id
    comps: dict[str, KgNode] = {}
    for c in r.components:
        n = observe(NodeKind.COMPONENT, {"repo": repo, "name": c.name},
                    {"repo": repo, "dir": c.dir, "ecosystems": c.ecosystems, "version": c.version,
                     "manifests": c.manifests, "engines": c.engines})
        comps[c.dir] = n
        s.components[c.dir] = n.node_id
        relate(repo_node.node_id, EdgeRel.CONTAINS, n.node_id, EdgeSource.MANIFEST)

    def owner(path: str) -> str | None:
        cands = [d for d in comps if d == "." or path == d or path.startswith(d + "/")]
        return max(cands, key=len) if cands else None

    mods: dict[str, KgNode] = {}
    for m in r.modules:
        n = observe(NodeKind.MODULE, {"repo": repo, "path": m.path},
                    {"repo": repo, "files": len(m.files), "languages": m.languages, "exports": m.exports[:50],
                     "symbolCount": m.symbol_count})
        mods[m.path] = n
        s.modules[m.path] = n.node_id
        own = owner(m.path)
        relate((comps[own] if own is not None else repo_node).node_id, EdgeRel.CONTAINS, n.node_id, EdgeSource.CODE_INDEX)
    for m in r.modules:
        for dep_mod, _ in m.depends_on:
            if dep_mod in mods:
                relate(mods[m.path].node_id, EdgeRel.DEPENDS_ON, mods[dep_mod].node_id, EdgeSource.CODE_INDEX)

    def dep_key(eco: str, name: str) -> str:
        return f"{eco}:{normalize_package_name(eco, name)}"

    for c in r.components:
        comp = comps[c.dir]
        by_pkg: dict[str, KgNode] = {}
        for d in c.dependencies:
            n = observe(NodeKind.DEPENDENCY, {"ecosystem": d.ecosystem, "name": d.name, "version": d.version or d.range},
                        {"ecosystem": d.ecosystem, "name": d.name, "version": d.version, "range": d.range,
                         "scope": d.scope})
            s.dependencies[f"{c.dir}|{dep_key(d.ecosystem, d.name)}"] = n.node_id
            by_pkg[dep_key(d.ecosystem, d.name)] = n
            relate(comp.node_id, EdgeRel.DEPENDS_ON, n.node_id, EdgeSource.MANIFEST)
        for m in r.modules:
            if owner(m.path) != c.dir:
                continue
            for ext in m.external_packages:
                eco, _, name = ext.partition(":")
                dep = by_pkg.get(dep_key(eco, name))
                if dep is not None:
                    relate(mods[m.path].node_id, EdgeRel.DEPENDS_ON, dep.node_id, EdgeSource.CODE_INDEX)

    for e in r.endpoints:
        n = observe(NodeKind.API_ENDPOINT, {"service": e.service, "method": e.route.method,
                                            "path": e.route.normalized_path},
                    {"repo": repo, "framework": e.route.framework, "file": e.file, "line": e.route.line,
                     "rawPath": e.route.path, "handler": e.route.handler})
        s.endpoints[n.identity_key] = n.node_id
        mod = mods.get(e.file.rsplit("/", 1)[0] if "/" in e.file else ".")
        ecomp = comps.get(e.component) if e.component is not None else None
        exposer = ecomp or mod
        if exposer is not None:
            relate(exposer.node_id, EdgeRel.EXPOSES, n.node_id, EdgeSource.CODE_INDEX)
        if mod is not None:
            relate(n.node_id, EdgeRel.DEPENDS_ON, mod.node_id, EdgeSource.CODE_INDEX)

    current = {repo_node.node_id, *(n.node_id for n in comps.values()), *(n.node_id for n in mods.values()),
               *s.endpoints.values()}
    stale = kg.find(tenant_id, kinds=[NodeKind.COMPONENT, NodeKind.MODULE, NodeKind.API_ENDPOINT],
                    props_contain={"repo": repo, "ingestedBy": INGESTED_BY}, as_of=at)
    for n in stale:
        if n.node_id not in current:
            kg.expire(tenant_id, n.node_id, at)
            s.expired_nodes += 1
    for ed in kg.edges(tenant_id, from_ids=sorted(current), rels=_MANAGED_RELS, as_of=at):
        if ed.source in _MANAGED_SOURCES and (ed.from_id, ed.rel, ed.to_id) not in observed:
            kg.unrelate(tenant_id, ed.from_id, ed.to_id, ed.rel, at)
            s.expired_edges += 1
    return s
