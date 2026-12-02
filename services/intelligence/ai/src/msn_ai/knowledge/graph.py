"""KnowledgeGraph repository service (S11, docs/03 §13, docs/08 §8).

Agents and indexers submit OBSERVATIONS; identity is computed by code and nodes are upserted by identity (never
duplicated). Every method takes `tenant_id` first and passes it to the store, which scopes every read/write.
"""
from __future__ import annotations

import json
import re
import uuid
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

from .identity import IdentityError, compute_identity_key, dependency_prefix
from .model import (
    Clock,
    Direction,
    EdgeFilter,
    KgAnchor,
    KgEdge,
    KgError,
    KgNode,
    KgStore,
    NodeFilter,
    iso,
    norm_iso,
    system_clock,
)
from .vocabulary import (
    CODE_DERIVED_RELS,
    DEFAULT_IMPACT_RELS,
    KIND_STATES,
    REL_CONSTRAINTS,
    SOURCE_AUTHORITY,
    AnchorRelation,
    EdgeRel,
    EdgeSource,
    KgGraph,
    NodeKind,
    graph_of,
    graph_of_rel,
    rel_allowed_in,
)

MAX_DEPTH = 10


@dataclass(frozen=True)
class NodeObservation:
    kind: NodeKind | str
    identity: Mapping[str, Any]
    project_id: str | None = None
    props: Mapping[str, Any] | None = None
    state: str | None = None
    observed_at: str | None = None


@dataclass(frozen=True)
class EdgeObservation:
    from_id: str
    to_id: str
    rel: EdgeRel | str
    source: EdgeSource | str
    observed_at: str | None = None


@dataclass(frozen=True)
class UpsertResult:
    node: KgNode
    created: bool
    changed: bool


@dataclass(frozen=True)
class ImpactHit:
    node: KgNode
    depth: int


@dataclass(frozen=True)
class DependentHit:
    node: KgNode
    rels: list[EdgeRel]
    via: KgNode


@dataclass(frozen=True)
class UpgradeVersion:
    dependency: KgNode
    users: list[KgNode]


@dataclass(frozen=True)
class UpgradeImpact:
    ecosystem: str
    name: str
    versions: list[UpgradeVersion]
    impacted: list[ImpactHit]


@dataclass(frozen=True)
class GlossaryEntry:
    term: str
    definition: str
    aliases: list[str]
    node: KgNode


@dataclass
class TraceabilityReport:
    root: KgNode
    scope: list[KgNode]
    anchors: list[KgAnchor]
    code_changes: list[KgNode]
    agent_runs: list[KgNode]
    tasks: list[KgNode]
    work_items: list[KgNode]
    adrs: list[KgNode]
    test_runs: list[KgNode]
    releases: list[KgNode]
    incidents: list[KgNode]
    evidence_by_kind: dict[NodeKind, list[KgNode]] = field(default_factory=dict)
    links: list[KgEdge] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        def n(x: KgNode) -> dict[str, Any]:
            return {"node_id": x.node_id, "kind": x.kind.value, "identity_key": x.identity_key, "state": x.state}

        return {
            "root": n(self.root), "scope": [n(x) for x in self.scope],
            "anchors": [{"evidence_node_id": a.evidence_node_id, "knowledge_node_id": a.knowledge_node_id,
                         "relation": a.relation.value} for a in self.anchors],
            "code_changes": [n(x) for x in self.code_changes], "agent_runs": [n(x) for x in self.agent_runs],
            "tasks": [n(x) for x in self.tasks], "work_items": [n(x) for x in self.work_items],
            "adrs": [n(x) for x in self.adrs], "test_runs": [n(x) for x in self.test_runs],
            "releases": [n(x) for x in self.releases], "incidents": [n(x) for x in self.incidents],
            "links": [{"from_id": e.from_id, "rel": e.rel.value, "to_id": e.to_id} for e in self.links],
        }


def _valid(n: KgNode, at: str) -> bool:
    return n.valid_from <= at and (n.valid_until is None or n.valid_until > at)


class KnowledgeGraph:
    def __init__(self, store: KgStore, clock: Clock = system_clock, new_id: Callable[[], str] | None = None) -> None:
        self.store = store
        self._clock = clock
        self._new_id = new_id or (lambda: f"node_{uuid.uuid4().hex}")

    def _now(self) -> str:
        return iso(self._clock())

    def _at(self, as_of: str | None) -> str:
        return norm_iso(as_of) if as_of else self._now()

    @staticmethod
    def _tenant(tenant_id: str) -> str:
        if not tenant_id or not tenant_id.strip():
            raise KgError("BAD_INPUT", "tenant_id is required for every knowledge-graph operation")
        return tenant_id

    def identity_key(self, kind: NodeKind | str, identity: Mapping[str, Any]) -> str:
        try:
            return compute_identity_key(kind, identity)
        except IdentityError as exc:
            raise KgError("BAD_INPUT", str(exc)) from exc

    @staticmethod
    def _kind(kind: NodeKind | str) -> NodeKind:
        try:
            return NodeKind(kind)
        except ValueError as exc:
            raise KgError("BAD_INPUT", f"unknown node kind '{kind}' (closed vocabulary)") from exc

    # ------------------------------------------------------------------ state machine
    @staticmethod
    def _initial_state(kind: NodeKind) -> str | None:
        sm = KIND_STATES.get(kind)
        return next(iter(sm)) if sm else None

    @staticmethod
    def _assert_state(kind: NodeKind, state: str) -> None:
        sm = KIND_STATES.get(kind)
        if sm is None:
            raise KgError("BAD_INPUT", f"{kind.value} nodes are stateless")
        if state not in sm:
            raise KgError("BAD_INPUT", f"invalid state '{state}' for {kind.value}")

    def _assert_transition(self, kind: NodeKind, frm: str | None, to: str) -> None:
        self._assert_state(kind, to)
        if frm is not None and to not in KIND_STATES[kind].get(frm, ()):
            raise KgError("BAD_INPUT", f"illegal {kind.value} transition {frm} → {to}")

    # ------------------------------------------------------------------ nodes
    def observe(self, tenant_id: str, obs: NodeObservation) -> UpsertResult:
        """Upsert by computed identity. Never duplicates; props merge; re-observing an expired node revives it."""
        tenant_id = self._tenant(tenant_id)
        kind = self._kind(obs.kind)
        key = self.identity_key(kind, obs.identity)
        at = norm_iso(obs.observed_at) if obs.observed_at else self._now()
        identity_props = {k: v for k, v in obs.identity.items()}
        for _ in range(2):
            existing = self.store.find_by_identity(tenant_id, kind, key)
            if existing is None:
                if obs.state is not None:
                    self._assert_state(kind, obs.state)
                node = KgNode(
                    node_id=self._new_id(), tenant_id=tenant_id, project_id=obs.project_id, graph=graph_of(kind),
                    kind=kind, identity_key=key, props={**identity_props, **dict(obs.props or {})},
                    state=obs.state if obs.state is not None else self._initial_state(kind),
                    valid_from=at, valid_until=None, created_at=at, updated_at=at,
                )
                if self.store.insert_node(node):
                    return UpsertResult(node, True, True)
                continue  # lost a race on the identity key → merge into the winner
            upd: dict[str, Any] = {"props": {**existing.props, **dict(obs.props or {})}}
            if obs.project_id is not None and existing.project_id is None:
                upd["project_id"] = obs.project_id
            if obs.state is not None and obs.state != existing.state:
                self._assert_transition(kind, existing.state, obs.state)
                upd["state"] = obs.state
            if existing.valid_until is not None and existing.valid_until <= at:
                upd["valid_until"] = None
                upd["valid_from"] = at
            nxt = existing.model_copy(update=upd)
            changed = json.dumps(nxt.model_dump(mode="json"), sort_keys=True) != json.dumps(
                existing.model_dump(mode="json"), sort_keys=True)
            if changed:
                nxt = nxt.model_copy(update={"updated_at": at})
                self.store.update_node(nxt)
            return UpsertResult(nxt, False, changed)
        raise KgError("INTERNAL", f"could not upsert {kind.value} {key}")

    def get_node(self, tenant_id: str, node_id: str) -> KgNode | None:
        return self.store.get_node(self._tenant(tenant_id), node_id)

    def resolve(self, tenant_id: str, kind: NodeKind | str, identity: Mapping[str, Any]) -> KgNode | None:
        k = self._kind(kind)
        return self.store.find_by_identity(self._tenant(tenant_id), k, self.identity_key(k, identity))

    def find_by_key(self, tenant_id: str, kind: NodeKind | str, identity_key: str) -> KgNode | None:
        return self.store.find_by_identity(self._tenant(tenant_id), self._kind(kind), identity_key)

    def _must(self, tenant_id: str, node_id: str) -> KgNode:
        n = self.store.get_node(self._tenant(tenant_id), node_id)
        if n is None:
            raise KgError("NOT_FOUND", f"node {node_id} not found")
        return n

    def transition(self, tenant_id: str, node_id: str, to: str) -> KgNode:
        n = self._must(tenant_id, node_id)
        if n.state == to:
            return n
        self._assert_transition(n.kind, n.state, to)
        nxt = n.model_copy(update={"state": to, "updated_at": self._now()})
        self.store.update_node(nxt)
        return nxt

    def expire(self, tenant_id: str, node_id: str, at: str | None = None) -> KgNode:
        """Close the validity window of a node (and its open edges). History is kept."""
        n = self._must(tenant_id, node_id)
        when = self._at(at)
        if n.valid_until is not None and n.valid_until <= when:
            return n
        if when <= n.valid_from:
            raise KgError("BAD_INPUT", f"expiry {when} must be after valid_from {n.valid_from}")
        nxt = n.model_copy(update={"valid_until": when, "updated_at": self._now()})
        self.store.update_node(nxt)
        edges = (self.store.list_edges(tenant_id, EdgeFilter(from_ids=[node_id], valid_at=when))
                 + self.store.list_edges(tenant_id, EdgeFilter(to_ids=[node_id], valid_at=when)))
        for e in edges:
            if e.valid_from < when:
                self.store.put_edge(e.model_copy(update={"valid_until": when}))
        return nxt

    # ------------------------------------------------------------------ edges
    def relate(self, tenant_id: str, obs: EdgeObservation) -> KgEdge:
        tenant_id = self._tenant(tenant_id)
        try:
            rel = EdgeRel(obs.rel)
        except ValueError as exc:
            raise KgError("BAD_INPUT", f"unknown relation '{obs.rel}' (closed vocabulary)") from exc
        try:
            source = EdgeSource(obs.source)
        except ValueError as exc:
            raise KgError("BAD_INPUT", f"unknown edge source '{obs.source}'") from exc
        if obs.from_id == obs.to_id:
            raise KgError("BAD_INPUT", "self loops are not allowed")
        if source is EdgeSource.AGENT_OBSERVATION and rel in CODE_DERIVED_RELS:
            raise KgError("POLICY_DENY", f"{rel.value} is derived from the code index; agents may not assert it")
        frm, to = self._must(tenant_id, obs.from_id), self._must(tenant_id, obs.to_id)
        g = graph_of_rel(rel)
        if frm.graph is not to.graph or not rel_allowed_in(rel, frm.graph):
            raise KgError("BAD_INPUT", f"{rel.value} links {g.value} nodes only (use anchors across graphs)")
        dom, rng = REL_CONSTRAINTS.get(rel, (None, None))
        if dom is not None and frm.kind not in dom:
            raise KgError("BAD_INPUT", f"{rel.value} cannot start at {frm.kind.value}")
        if rng is not None and to.kind not in rng:
            raise KgError("BAD_INPUT", f"{rel.value} cannot end at {to.kind.value}")
        at = norm_iso(obs.observed_at) if obs.observed_at else self._now()
        existing = self.store.get_edge(tenant_id, frm.node_id, to.node_id, rel)
        if existing is None:
            edge = KgEdge(tenant_id=tenant_id, from_id=frm.node_id, to_id=to.node_id, rel=rel, source=source,
                          observed_at=at, valid_from=at, valid_until=None)
        else:
            keep = existing.source if SOURCE_AUTHORITY[existing.source] > SOURCE_AUTHORITY[source] else source
            revived = existing.valid_until is not None and existing.valid_until <= at
            edge = existing.model_copy(update={
                "source": keep, "observed_at": max(at, existing.observed_at),
                "valid_from": at if revived else existing.valid_from,
                "valid_until": None if revived else existing.valid_until,
            })
        self.store.put_edge(edge)
        return edge

    def unrelate(self, tenant_id: str, from_id: str, to_id: str, rel: EdgeRel | str, at: str | None = None) -> None:
        e = self.store.get_edge(self._tenant(tenant_id), from_id, to_id, EdgeRel(rel))
        when = self._at(at)
        if e is None or (e.valid_until is not None and e.valid_until <= when):
            return
        if when <= e.valid_from:
            raise KgError("BAD_INPUT", "edge expiry must be after valid_from")
        self.store.put_edge(e.model_copy(update={"valid_until": when}))

    def edges(self, tenant_id: str, from_ids: Sequence[str] | None = None, to_ids: Sequence[str] | None = None,
              rels: Sequence[EdgeRel] | None = None, as_of: str | None = None,
              include_expired: bool = False) -> list[KgEdge]:
        return self.store.list_edges(self._tenant(tenant_id), EdgeFilter(
            from_ids=from_ids, to_ids=to_ids, rels=rels, valid_at=None if include_expired else self._at(as_of)))

    # ------------------------------------------------------------------ anchors
    def anchor(self, tenant_id: str, evidence_node_id: str, knowledge_node_id: str,
               relation: AnchorRelation | str) -> KgAnchor:
        try:
            rel = AnchorRelation(relation)
        except ValueError as exc:
            raise KgError("BAD_INPUT", f"unknown anchor relation '{relation}'") from exc
        ev, kn = self._must(tenant_id, evidence_node_id), self._must(tenant_id, knowledge_node_id)
        if ev.graph is not KgGraph.EVIDENCE or kn.graph is not KgGraph.ENGINEERING:
            raise KgError("BAD_INPUT", "anchors link an evidence node to an engineering node")
        a = KgAnchor(tenant_id=tenant_id, evidence_node_id=ev.node_id, knowledge_node_id=kn.node_id, relation=rel,
                     created_at=self._now())
        self.store.put_anchor(a)
        return a

    # ------------------------------------------------------------------ queries
    def find(self, tenant_id: str, kinds: Sequence[NodeKind] | None = None, identity_prefix: str | None = None,
             project_id: str | None = None, props_contain: dict[str, Any] | None = None, as_of: str | None = None,
             include_expired: bool = False) -> list[KgNode]:
        return self.store.find_nodes(self._tenant(tenant_id), NodeFilter(
            kinds=kinds, identity_prefix=identity_prefix, project_id=project_id, props_contain=props_contain,
            valid_at=None if include_expired else self._at(as_of)))

    def neighborhood(self, tenant_id: str, start_ids: Sequence[str], rels: Sequence[EdgeRel] | None = None,
                     direction: Direction = "out", depth: int = 1, kinds: Sequence[NodeKind] | None = None,
                     as_of: str | None = None) -> list[ImpactHit]:
        tenant_id = self._tenant(tenant_id)
        d = min(max(depth, 0), MAX_DEPTH)
        hits = self.store.traverse(tenant_id, list(start_ids), rels, direction, d, self._at(as_of))
        nodes = {n.node_id: n for n in self.store.get_nodes(tenant_id, [h.node_id for h in hits])}
        return [ImpactHit(nodes[h.node_id], h.depth) for h in hits
                if h.node_id in nodes and (kinds is None or nodes[h.node_id].kind in kinds)]

    def impact(self, tenant_id: str, node_id: str, rels: Sequence[EdgeRel] | None = None, depth: int = 5,
               kinds: Sequence[NodeKind] | None = None, as_of: str | None = None) -> list[ImpactHit]:
        """Impact analysis: reverse traversal over dependency-like edges ("who depends on / contains / exposes X")."""
        self._must(tenant_id, node_id)
        return self.neighborhood(tenant_id, [node_id], rels or DEFAULT_IMPACT_RELS, "in", depth, kinds, as_of)

    def adrs_affecting(self, tenant_id: str, node_id: str, include_containers: bool = True, active_only: bool = True,
                       as_of: str | None = None) -> list[KgNode]:
        """ADRs that affect a node: `adr AFFECTS x` or `x DECIDED_BY adr`, for x (and its containers)."""
        self._must(tenant_id, node_id)
        at = self._at(as_of)
        scope = [node_id]
        if include_containers:
            scope += [h.node_id for h in self.store.traverse(tenant_id, [node_id], [EdgeRel.CONTAINS], "in",
                                                             MAX_DEPTH, at)]
        ids: set[str] = set()
        ids |= {e.from_id for e in self.store.list_edges(tenant_id, EdgeFilter(to_ids=scope, rels=[EdgeRel.AFFECTS],
                                                                                 valid_at=at))}
        ids |= {e.to_id for e in self.store.list_edges(tenant_id, EdgeFilter(from_ids=scope, rels=[EdgeRel.DECIDED_BY],
                                                                               valid_at=at))}
        inactive = {"superseded", "deprecated", "rejected"}
        return [n for n in self.store.get_nodes(tenant_id, sorted(ids))
                if n.kind is NodeKind.ADR and _valid(n, at) and (not active_only or (n.state or "") not in inactive)]

    def dependents_of(self, tenant_id: str, node_id: str, as_of: str | None = None) -> list[DependentHit]:
        """Dependents of a datastore/table (READS / WRITES / DEPENDS_ON), including tables a datastore contains."""
        target = self._must(tenant_id, node_id)
        at = self._at(as_of)
        targets = [target]
        if target.kind is NodeKind.DATASTORE:
            tables = self.store.traverse(tenant_id, [node_id], [EdgeRel.CONTAINS, EdgeRel.HAS], "out", 1, at)
            targets += [n for n in self.store.get_nodes(tenant_id, [t.node_id for t in tables])
                        if n.kind is NodeKind.TABLE]
        by_id = {t.node_id: t for t in targets}
        edges = self.store.list_edges(tenant_id, EdgeFilter(to_ids=list(by_id), rels=[
            EdgeRel.READS, EdgeRel.WRITES, EdgeRel.DEPENDS_ON], valid_at=at))
        agg: dict[tuple[str, str], set[EdgeRel]] = {}
        for e in edges:
            agg.setdefault((e.from_id, e.to_id), set()).add(e.rel)
        nodes = {n.node_id: n for n in self.store.get_nodes(tenant_id, [e.from_id for e in edges])}
        out = [DependentHit(nodes[f], sorted(rs, key=lambda r: r.value), by_id[t]) for (f, t), rs in agg.items()
               if f in nodes and _valid(nodes[f], at)]
        return sorted(out, key=lambda h: h.node.identity_key + h.via.identity_key)

    def upgrade_impact(self, tenant_id: str, ecosystem: str, name: str, version: str | None = None, depth: int = 4,
                       as_of: str | None = None) -> UpgradeImpact:
        """Which components/modules use dependency X (any or one version) and what is transitively affected."""
        tenant_id = self._tenant(tenant_id)
        at = self._at(as_of)
        deps = self.store.find_nodes(tenant_id, NodeFilter(kinds=[NodeKind.DEPENDENCY],
                                                           identity_prefix=dependency_prefix(ecosystem, name),
                                                           valid_at=at))
        if version is not None:
            key = self.identity_key(NodeKind.DEPENDENCY, {"ecosystem": ecosystem, "name": name, "version": version})
            deps = [d for d in deps if d.identity_key == key]
        versions: list[UpgradeVersion] = []
        user_ids: set[str] = set()
        for d in deps:
            edges = self.store.list_edges(tenant_id, EdgeFilter(to_ids=[d.node_id], rels=[EdgeRel.DEPENDS_ON],
                                                                 valid_at=at))
            users = [u for u in self.store.get_nodes(tenant_id, [e.from_id for e in edges]) if _valid(u, at)]
            user_ids |= {u.node_id for u in users}
            versions.append(UpgradeVersion(d, users))
        impacted = ([h for h in self.neighborhood(tenant_id, sorted(user_ids), DEFAULT_IMPACT_RELS, "in", depth,
                                                  None, at) if h.node.node_id not in user_ids] if user_ids else [])
        return UpgradeImpact(ecosystem.lower(), name, versions, impacted)

    def traceability(self, tenant_id: str, node_id: str, evidence_depth: int = 4,
                     as_of: str | None = None) -> TraceabilityReport:
        """API / component / module → anchored code changes → agent runs → tasks → ADRs → tests → releases → incidents."""
        root = self._must(tenant_id, node_id)
        if root.graph is not KgGraph.ENGINEERING:
            raise KgError("BAD_INPUT", "traceability starts from an engineering node")
        at = self._at(as_of)
        st = self.store
        down = st.traverse(tenant_id, [node_id], [EdgeRel.CONTAINS, EdgeRel.EXPOSES], "out", MAX_DEPTH, at)
        up = st.traverse(tenant_id, [node_id], [EdgeRel.CONTAINS, EdgeRel.EXPOSES], "in", 2, at)
        impl = st.traverse(tenant_id, [node_id], [EdgeRel.DEPENDS_ON], "out", 1, at)
        impl_nodes = [n for n in st.get_nodes(tenant_id, [h.node_id for h in impl]) if n.kind is NodeKind.MODULE]
        scope_ids = list(dict.fromkeys([node_id, *(h.node_id for h in down), *(h.node_id for h in up),
                                        *(n.node_id for n in impl_nodes)]))
        scope = st.get_nodes(tenant_id, scope_ids)
        anchor_scope = list(dict.fromkeys([node_id, *(h.node_id for h in down), *(n.node_id for n in impl_nodes)]))
        anchors = st.list_anchors(tenant_id, knowledge_node_ids=anchor_scope)
        seeds = list(dict.fromkeys(a.evidence_node_id for a in anchors))
        reached = st.traverse(tenant_id, seeds, None, "both", evidence_depth, at) if seeds else []
        ev_ids = list(dict.fromkeys([*seeds, *(h.node_id for h in reached)]))
        evidence = [n for n in st.get_nodes(tenant_id, ev_ids) if n.graph is KgGraph.EVIDENCE]
        ev_set = {n.node_id for n in evidence}
        links = ([e for e in st.list_edges(tenant_id, EdgeFilter(from_ids=sorted(ev_set), valid_at=at))
                  if e.to_id in ev_set] if ev_set else [])
        by_kind: dict[NodeKind, list[KgNode]] = {}
        for n in evidence:
            by_kind.setdefault(n.kind, []).append(n)
        adrs: dict[str, KgNode] = {a.node_id: a for a in self.adrs_affecting(tenant_id, node_id, True, False, at)}
        for sid in scope_ids:
            if sid != node_id:
                adrs.update({a.node_id: a for a in self.adrs_affecting(tenant_id, sid, False, False, at)})

        def of(k: NodeKind) -> list[KgNode]:
            return by_kind.get(k, [])

        return TraceabilityReport(
            root=root, scope=scope, anchors=anchors, links=links, evidence_by_kind=by_kind,
            code_changes=of(NodeKind.CODE_CHANGE), agent_runs=of(NodeKind.AGENT_RUN), tasks=of(NodeKind.TASK),
            work_items=of(NodeKind.WORK_ITEM), adrs=sorted(adrs.values(), key=lambda a: a.identity_key),
            test_runs=of(NodeKind.TEST_RUN), releases=of(NodeKind.RELEASE), incidents=of(NodeKind.INCIDENT),
        )

    # ------------------------------------------------------------------ glossary
    def define_term(self, tenant_id: str, term: str, definition: str, aliases: Sequence[str] = (),
                    project_id: str | None = None, defined_by: str | None = None,
                    source: EdgeSource = EdgeSource.HUMAN) -> KgNode:
        if not definition.strip():
            raise KgError("BAD_INPUT", "glossary definition is required")
        prev = self.resolve(tenant_id, NodeKind.GLOSSARY_TERM, {"term": term})
        prev_aliases = list(prev.props.get("aliases") or []) if prev else []
        merged = sorted({a.strip() for a in [*prev_aliases, *aliases] if a.strip()})
        res = self.observe(tenant_id, NodeObservation(
            kind=NodeKind.GLOSSARY_TERM, identity={"term": term}, project_id=project_id,
            props={"term": term.strip(), "definition": definition.strip(), "aliases": merged}))
        if defined_by:
            self.relate(tenant_id, EdgeObservation(defined_by, res.node.node_id, EdgeRel.DEFINES_TERM, source))
        return res.node

    def glossary(self, tenant_id: str, project_id: str | None = None, as_of: str | None = None) -> list[GlossaryEntry]:
        nodes = self.find(tenant_id, kinds=[NodeKind.GLOSSARY_TERM], project_id=project_id, as_of=as_of)
        return [GlossaryEntry(str(n.props.get("term", "")), str(n.props.get("definition", "")),
                              list(n.props.get("aliases") or []), n) for n in nodes]

    def lookup_term(self, tenant_id: str, text: str, project_id: str | None = None) -> GlossaryEntry | None:
        def norm(s: str) -> str:
            return re.sub(r"\s+", " ", s.strip().lower())

        q = norm(text)
        return next((g for g in self.glossary(tenant_id, project_id)
                     if norm(g.term) == q or any(norm(a) == q for a in g.aliases)), None)

    def terms_in(self, tenant_id: str, text: str, project_id: str | None = None) -> list[GlossaryEntry]:
        def words(s: str) -> str:
            return re.sub(r"[^\w]+", " ", s.lower()).strip()

        hay = f" {words(text)} "

        def has(s: str) -> bool:
            t = words(s)
            return bool(t) and f" {t} " in hay

        return [g for g in self.glossary(tenant_id, project_id) if has(g.term) or any(has(a) for a in g.aliases)]


# ---------------------------------------------------------------------- read port for Memory / Context engines
@dataclass(frozen=True)
class GraphFact:
    from_id: str
    from_kind: NodeKind
    from_key: str
    rel: EdgeRel
    to_id: str
    to_kind: NodeKind
    to_key: str
    source: EdgeSource
    depth: int
    text: str


class GraphProvider:
    """Tenant-bound neighbour facts rendered as one-line text (Context Engine graph slot, Memory graph retrieval)."""

    def __init__(self, kg: KnowledgeGraph, tenant_id: str) -> None:
        self._kg = kg
        self._tenant = tenant_id

    def neighbors(self, node_id: str, rels: Sequence[EdgeRel] | None = None, depth: int = 1,
                  as_of: str | None = None, limit: int | None = None) -> list[GraphFact]:
        seed = self._kg.get_node(self._tenant, node_id)
        if seed is None:
            return []
        hits = self._kg.neighborhood(self._tenant, [node_id], rels, "both", depth, None, as_of)
        dist = {node_id: 0, **{h.node.node_id: h.depth for h in hits}}
        nodes = {seed.node_id: seed, **{h.node.node_id: h.node for h in hits}}
        edges = [e for e in self._kg.edges(self._tenant, from_ids=list(nodes), rels=rels, as_of=as_of)
                 if e.to_id in nodes]
        facts: list[GraphFact] = []
        for e in edges:
            a, b = nodes[e.from_id], nodes[e.to_id]
            d = max(dist[e.from_id], dist[e.to_id])
            if d == 0 or min(dist[e.from_id], dist[e.to_id]) >= depth:
                continue
            facts.append(GraphFact(a.node_id, a.kind, a.identity_key, e.rel, b.node_id, b.kind, b.identity_key,
                                   e.source, d, f"{a.kind.value} {a.identity_key} {e.rel.value} "
                                                f"{b.kind.value} {b.identity_key} [{e.source.value}]"))
        facts.sort(key=lambda f: (f.depth, f.text))
        return facts[:limit] if limit is not None else facts
