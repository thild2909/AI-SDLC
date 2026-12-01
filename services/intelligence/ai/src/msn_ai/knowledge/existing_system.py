"""Existing System Specification (brownfield spec-miner; Craft Anything "Study" + ECC spec-miner, re-implemented).

Built ONLY from what the code index / extractors put in the Knowledge Graph (authoritative, `code_index` / `manifest`
provenance) plus the execution graph (which interfaces have test evidence). Nothing is inferred by a model, so every
statement is `observed` and cites its location. Sections carry coverage + limitations (Craft evidence style):
an absent section is `unknown`, never "none". Interfaces become as-is behaviours in EARS, ready to seed a change spec
("the system SHALL keep doing X") and the regression baseline of a modernisation.
"""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

from .graph import KnowledgeGraph
from .identity import normalize_repo
from .model import KgError
from .vocabulary import AnchorRelation, EdgeRel, NodeKind

Coverage = Literal["complete", "partial", "unknown"]


class Section(BaseModel):
    coverage: Coverage
    source: str = "code_index"
    limitations: list[str] = Field(default_factory=list)


class EndpointSpec(BaseModel):
    method: str
    path: str
    service: str
    handler: str = ""
    location: str = ""      # file:line
    tested: bool = False    # anchored test_run / evidence in the execution graph
    behaviour: str          # as-is EARS statement (observed interface)


class ComponentSpec(BaseModel):
    name: str
    dir: str = ""
    ecosystems: list[str] = Field(default_factory=list)
    version: str | None = None
    modules: int = 0
    dependencies: list[str] = Field(default_factory=list)
    endpoints: list[EndpointSpec] = Field(default_factory=list)


class ExistingSystemSpec(BaseModel):
    repository: str
    components: list[ComponentSpec]
    components_section: Section
    interfaces_section: Section
    data_section: Section
    tables: list[str] = Field(default_factory=list)
    decisions: list[str] = Field(default_factory=list)  # ADRs affecting the repository
    glossary: list[str] = Field(default_factory=list)
    unknowns: list[str] = Field(default_factory=list)   # what the next study step must answer


def _ears(method: str, path: str, handler: str) -> str:
    h = f" (handled by {handler})" if handler else ""
    return f"WHEN a client sends {method} {path} THE SYSTEM SHALL keep serving it{h}"


def existing_system_spec(kg: KnowledgeGraph, tenant_id: str, repo: str) -> ExistingSystemSpec:
    key = normalize_repo(repo)
    repo_node = kg.find_by_key(tenant_id, NodeKind.REPOSITORY, key)
    if repo_node is None:
        raise KgError("NOT_FOUND", f"repository {key} is not indexed (run IndexRepository first)")
    comp_edges = kg.edges(tenant_id, from_ids=[repo_node.node_id], rels=[EdgeRel.CONTAINS])
    comps = [n for n in kg.store.get_nodes(tenant_id, [e.to_id for e in comp_edges]) if n.kind is NodeKind.COMPONENT]
    endpoints_all = kg.find(tenant_id, kinds=[NodeKind.API_ENDPOINT])
    endpoints_all = [n for n in endpoints_all if normalize_repo(str(n.props.get("repo") or "")) == key]
    tested_ids = {a.knowledge_node_id for a in kg.store.list_anchors(tenant_id, knowledge_node_ids=[n.node_id for n in endpoints_all])
                  if a.relation in (AnchorRelation.TESTS, AnchorRelation.OBSERVED_ON)} if endpoints_all else set()
    exposes = kg.edges(tenant_id, from_ids=[c.node_id for c in comps], rels=[EdgeRel.EXPOSES]) if comps else []
    exposed_by: dict[str, str] = {e.to_id: e.from_id for e in exposes}

    def ep(n: object) -> EndpointSpec:
        p = n.props  # type: ignore[attr-defined]
        method, path = str(p.get("method", "")).upper(), str(p.get("path", ""))
        loc = f"{p.get('file', '')}:{p.get('line', '')}" if p.get("file") else ""
        return EndpointSpec(method=method, path=path, service=str(p.get("service", "")), handler=str(p.get("handler") or ""),
                            location=loc, tested=n.node_id in tested_ids,  # type: ignore[attr-defined]
                            behaviour=_ears(method, path, str(p.get("handler") or "")))

    components: list[ComponentSpec] = []
    for c in sorted(comps, key=lambda x: str(x.props.get("dir", ""))):
        deps = kg.edges(tenant_id, from_ids=[c.node_id], rels=[EdgeRel.DEPENDS_ON])
        dep_nodes = [n for n in kg.store.get_nodes(tenant_id, [e.to_id for e in deps]) if n.kind is NodeKind.DEPENDENCY]
        mods = kg.edges(tenant_id, from_ids=[c.node_id], rels=[EdgeRel.CONTAINS])
        components.append(ComponentSpec(
            name=str(c.props.get("name") or c.identity_key.split("#")[-1]), dir=str(c.props.get("dir") or ""),
            ecosystems=[str(x) for x in c.props.get("ecosystems") or []], version=c.props.get("version"),
            modules=len(mods), dependencies=sorted(d.identity_key for d in dep_nodes)[:200],
            endpoints=sorted((ep(n) for n in endpoints_all if exposed_by.get(n.node_id) == c.node_id),
                             key=lambda x: (x.path, x.method))))
    unowned = [ep(n) for n in endpoints_all if n.node_id not in exposed_by or exposed_by[n.node_id] not in
               {c.node_id for c in comps}]
    if unowned:
        components.append(ComponentSpec(name="(unattributed)", endpoints=sorted(unowned, key=lambda x: (x.path, x.method))))

    tables = sorted(n.identity_key for n in kg.find(tenant_id, kinds=[NodeKind.TABLE]))
    adrs = sorted(a.identity_key for a in kg.adrs_affecting(tenant_id, repo_node.node_id, True, True))
    glossary = sorted(t.term for t in kg.glossary(tenant_id))
    unknowns: list[str] = []
    all_eps = [e for c in components for e in c.endpoints]
    untested = [f"{e.method} {e.path}" for e in all_eps if not e.tested]
    if untested:
        unknowns.append(f"{len(untested)}/{len(all_eps)} interfaces have no test evidence in the execution graph "
                        f"(e.g. {', '.join(untested[:5])}): characterise them before changing behaviour")
    if not tables:
        unknowns.append("no database schema is indexed: run the SQL/migration extractor or provide the schema")
    if not adrs:
        unknowns.append("no architecture decisions recorded for this repository: interview owners for the key ones")
    files = int(repo_node.props.get("files") or 0)
    return ExistingSystemSpec(
        repository=key, components=components,
        components_section=Section(coverage="complete" if comps else "unknown", source="manifest",
                                   limitations=[] if comps else ["no component manifests found"]),
        interfaces_section=Section(coverage="partial" if all_eps else "unknown",
                                   limitations=["HTTP routes from supported frameworks only (tree-sitter); gRPC/queue "
                                                "consumers come from the proto/architecture extractors"]
                                   + ([] if files else ["repository file count unknown"])),
        data_section=Section(coverage="complete" if tables else "unknown",
                             limitations=[] if tables else ["no table nodes in the graph"]),
        tables=tables, decisions=adrs, glossary=glossary, unknowns=unknowns)
