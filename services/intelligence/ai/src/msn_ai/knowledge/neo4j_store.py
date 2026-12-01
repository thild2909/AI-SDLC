"""Neo4j KgStore (docs/03 §13 storage decision: Neo4j 5, schema in db/neo4j/*.cypher).

Mapping
- Node: labels `:KgNode` + `:Eng` | `:Exec` + kind label (`:ApiEndpoint`, …); properties nodeId, tenantId, projectId,
  graph, kind, identityKey, propsJson (JSON text: Neo4j properties cannot hold maps), state, validFrom, validUntil,
  createdAt, updatedAt, name (display text for the fulltext index).
- Edge: relationship whose TYPE is the closed EdgeRel (interpolated only from the enum, never from input);
  properties tenantId, source, observedAt, validFrom, validUntil.
- Anchor: `(:Exec)-[:ANCHORS {relation, tenantId, createdAt}]->(:Eng)`.

Tenant isolation: every MATCH binds `tenantId: $tenant` on every node and relationship; edges/anchors are created only
between nodes matched in the caller's tenant, so a cross-tenant link is impossible even if the service layer is bypassed.
Timestamps are fixed-width ISO strings (same ordering semantics as the in-memory store).
"""
from __future__ import annotations

import json
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from neo4j import Driver, GraphDatabase, RoutingControl
from neo4j.exceptions import ConstraintError

from .model import (
    Direction,
    EdgeFilter,
    KgAnchor,
    KgEdge,
    KgNode,
    NodeFilter,
    TraverseHit,
    edge_order,
    json_contains,
    node_order,
)
from .vocabulary import AnchorRelation, EdgeRel, EdgeSource, KgGraph, NodeKind, kind_label

ANCHOR_TYPE = "ANCHORS"
_ALL_RELS = tuple(r.value for r in EdgeRel)
_VALID = "{v}.validFrom <= $at AND ({v}.validUntil IS NULL OR {v}.validUntil > $at)"
_NODE_RETURN = ("n.nodeId AS nodeId, n.tenantId AS tenantId, n.projectId AS projectId, n.graph AS graph, n.kind AS kind, "
                "n.identityKey AS identityKey, n.propsJson AS propsJson, n.state AS state, n.validFrom AS validFrom, "
                "n.validUntil AS validUntil, n.createdAt AS createdAt, n.updatedAt AS updatedAt")


def _graph_label(g: KgGraph) -> str:
    return "Eng" if g is KgGraph.ENGINEERING else "Exec"


def _rels(rels: Sequence[EdgeRel] | None) -> list[str]:
    return [EdgeRel(r).value for r in rels] if rels is not None else list(_ALL_RELS)


def _display_name(n: KgNode) -> str:
    for k in ("name", "term", "path", "title"):
        v = n.props.get(k)
        if isinstance(v, str) and v:
            return v
    return n.identity_key


def _to_node(r: Any) -> KgNode:
    return KgNode(
        node_id=r["nodeId"], tenant_id=r["tenantId"], project_id=r["projectId"], graph=KgGraph(r["graph"]),
        kind=NodeKind(r["kind"]), identity_key=r["identityKey"], props=json.loads(r["propsJson"] or "{}"),
        state=r["state"], valid_from=r["validFrom"], valid_until=r["validUntil"], created_at=r["createdAt"],
        updated_at=r["updatedAt"],
    )


def _to_edge(r: Any) -> KgEdge:
    return KgEdge(tenant_id=r["tenantId"], from_id=r["fromId"], to_id=r["toId"], rel=EdgeRel(r["rel"]),
                  source=EdgeSource(r["source"]), observed_at=r["observedAt"], valid_from=r["validFrom"],
                  valid_until=r["validUntil"])


class Neo4jKgStore:
    def __init__(self, driver: Driver, database: str | None = None) -> None:
        self._driver = driver
        self._db = database

    @classmethod
    def connect(cls, uri: str, user: str, password: str, database: str | None = None) -> Neo4jKgStore:
        return cls(GraphDatabase.driver(uri, auth=(user, password)), database)

    def close(self) -> None:
        self._driver.close()

    # ---- low level ------------------------------------------------------------------------------------------------
    def _read(self, query: str, **params: Any) -> list[Any]:
        res = self._driver.execute_query(query, params, database_=self._db, routing_=RoutingControl.READ)
        return list(res.records)

    def _write(self, query: str, **params: Any) -> list[Any]:
        res = self._driver.execute_query(query, params, database_=self._db, routing_=RoutingControl.WRITE)
        return list(res.records)

    def apply_schema(self, schema_dir: Path) -> int:
        """Apply db/neo4j/*.cypher (idempotent `IF NOT EXISTS` statements). Returns statements executed."""
        n = 0
        for f in sorted(schema_dir.glob("*.cypher")):
            body = "\n".join(line for line in f.read_text(encoding="utf-8").splitlines()
                             if not line.strip().startswith("//"))
            for stmt in (s.strip() for s in body.split(";")):
                if stmt:
                    self._write(stmt)
                    n += 1
        return n

    def purge_tenant(self, tenant_id: str) -> int:
        """Tenant offboarding / test cleanup: delete every node (and its relationships) of one tenant."""
        rec = self._write("MATCH (n:KgNode {tenantId: $tenant}) WITH n, n.nodeId AS id DETACH DELETE n "
                          "RETURN count(id) AS c", tenant=tenant_id)
        return int(rec[0]["c"]) if rec else 0

    # ---- nodes ----------------------------------------------------------------------------------------------------
    def get_node(self, tenant_id: str, node_id: str) -> KgNode | None:
        rows = self._read(f"MATCH (n:KgNode {{tenantId: $tenant, nodeId: $id}}) RETURN {_NODE_RETURN}",
                          tenant=tenant_id, id=node_id)
        return _to_node(rows[0]) if rows else None

    def get_nodes(self, tenant_id: str, node_ids: Sequence[str]) -> list[KgNode]:
        if not node_ids:
            return []
        rows = self._read(f"MATCH (n:KgNode {{tenantId: $tenant}}) WHERE n.nodeId IN $ids RETURN {_NODE_RETURN}",
                          tenant=tenant_id, ids=sorted(set(node_ids)))
        return sorted((_to_node(r) for r in rows), key=node_order)

    def find_by_identity(self, tenant_id: str, kind: NodeKind, identity_key: str) -> KgNode | None:
        rows = self._read(f"MATCH (n:KgNode {{tenantId: $tenant, kind: $kind, identityKey: $key}}) RETURN {_NODE_RETURN}",
                          tenant=tenant_id, kind=NodeKind(kind).value, key=identity_key)
        return _to_node(rows[0]) if rows else None

    def find_nodes(self, tenant_id: str, f: NodeFilter) -> list[KgNode]:
        where = ["n.tenantId = $tenant"]
        params: dict[str, Any] = {"tenant": tenant_id}
        if f.kinds is not None:
            where.append("n.kind IN $kinds")
            params["kinds"] = [NodeKind(k).value for k in f.kinds]
        if f.identity_prefix is not None:
            where.append("n.identityKey STARTS WITH $prefix")
            params["prefix"] = f.identity_prefix
        if f.project_id is not None:
            where.append("n.projectId = $project")
            params["project"] = f.project_id
        if f.valid_at is not None:
            where.append(_VALID.format(v="n"))
            params["at"] = f.valid_at
        rows = self._read(f"MATCH (n:KgNode) WHERE {' AND '.join(where)} RETURN {_NODE_RETURN}", **params)
        nodes = [_to_node(r) for r in rows]
        if f.props_contain:
            nodes = [n for n in nodes if json_contains(n.props, f.props_contain)]
        return sorted(nodes, key=node_order)

    def _node_params(self, node: KgNode) -> dict[str, Any]:
        return {
            "tenant": node.tenant_id, "id": node.node_id, "project": node.project_id, "graph": node.graph.value,
            "kind": node.kind.value, "key": node.identity_key, "props": json.dumps(node.props, sort_keys=True),
            "state": node.state, "vf": node.valid_from, "vu": node.valid_until, "ca": node.created_at,
            "ua": node.updated_at, "name": _display_name(node),
        }

    def insert_node(self, node: KgNode) -> bool:
        labels = f"KgNode:{_graph_label(node.graph)}:{kind_label(node.kind)}"
        q = (f"MERGE (n:{labels} {{tenantId: $tenant, kind: $kind, identityKey: $key}}) "
             "ON CREATE SET n.nodeId = $id, n.projectId = $project, n.graph = $graph, n.propsJson = $props, "
             "n.state = $state, n.validFrom = $vf, n.validUntil = $vu, n.createdAt = $ca, n.updatedAt = $ua, "
             "n.name = $name RETURN n.nodeId = $id AS created")
        try:
            rows = self._write(q, **self._node_params(node))
        except ConstraintError:
            return False  # node_id collision or a concurrent insert of the same identity
        return bool(rows and rows[0]["created"])

    def update_node(self, node: KgNode) -> None:
        q = ("MATCH (n:KgNode {tenantId: $tenant, nodeId: $id}) WHERE n.kind = $kind AND n.identityKey = $key "
             "SET n.projectId = $project, n.propsJson = $props, n.state = $state, n.validFrom = $vf, "
             "n.validUntil = $vu, n.updatedAt = $ua, n.name = $name RETURN count(n) AS c")
        rows = self._write(q, **self._node_params(node))
        if not rows or rows[0]["c"] == 0:
            raise KeyError(f"node {node.node_id} not found (or identity changed)")

    # ---- edges ----------------------------------------------------------------------------------------------------
    _EDGE_RETURN = ("a.nodeId AS fromId, b.nodeId AS toId, type(r) AS rel, r.tenantId AS tenantId, r.source AS source, "
                    "r.observedAt AS observedAt, r.validFrom AS validFrom, r.validUntil AS validUntil")

    def get_edge(self, tenant_id: str, from_id: str, to_id: str, rel: EdgeRel) -> KgEdge | None:
        q = (f"MATCH (a:KgNode {{tenantId: $tenant, nodeId: $from}})-[r:{EdgeRel(rel).value}]->"
             f"(b:KgNode {{tenantId: $tenant, nodeId: $to}}) WHERE r.tenantId = $tenant RETURN {self._EDGE_RETURN}")
        rows = self._read(q, tenant=tenant_id, **{"from": from_id, "to": to_id})
        return _to_edge(rows[0]) if rows else None

    def put_edge(self, edge: KgEdge) -> None:
        if edge.from_id == edge.to_id:
            raise ValueError("self loops are not allowed")
        q = (f"MATCH (a:KgNode {{tenantId: $tenant, nodeId: $from}}), (b:KgNode {{tenantId: $tenant, nodeId: $to}}) "
             f"MERGE (a)-[r:{EdgeRel(edge.rel).value}]->(b) "
             "SET r.tenantId = $tenant, r.source = $source, r.observedAt = $oa, r.validFrom = $vf, r.validUntil = $vu "
             "RETURN count(r) AS c")
        rows = self._write(q, tenant=edge.tenant_id, source=edge.source.value, oa=edge.observed_at, vf=edge.valid_from,
                           vu=edge.valid_until, **{"from": edge.from_id, "to": edge.to_id})
        if not rows or rows[0]["c"] == 0:
            raise ValueError("edge endpoints must exist in the same tenant")

    def list_edges(self, tenant_id: str, f: EdgeFilter) -> list[KgEdge]:
        where = ["r.tenantId = $tenant", "type(r) IN $rels"]
        params: dict[str, Any] = {"tenant": tenant_id, "rels": _rels(f.rels)}
        if f.from_ids is not None:
            where.append("a.nodeId IN $fromIds")
            params["fromIds"] = list(f.from_ids)
        if f.to_ids is not None:
            where.append("b.nodeId IN $toIds")
            params["toIds"] = list(f.to_ids)
        if f.valid_at is not None:
            where.append(_VALID.format(v="r"))
            params["at"] = f.valid_at
        q = (f"MATCH (a:KgNode {{tenantId: $tenant}})-[r]->(b:KgNode {{tenantId: $tenant}}) WHERE {' AND '.join(where)} "
             f"RETURN {self._EDGE_RETURN}")
        return sorted((_to_edge(r) for r in self._read(q, **params)), key=edge_order)

    # ---- anchors --------------------------------------------------------------------------------------------------
    def put_anchor(self, anchor: KgAnchor) -> bool:
        q = (f"MATCH (e:KgNode:Exec {{tenantId: $tenant, nodeId: $ev}}), (k:KgNode:Eng {{tenantId: $tenant, nodeId: $kn}}) "
             f"OPTIONAL MATCH (e)-[old:{ANCHOR_TYPE} {{relation: $rel}}]->(k) "
             f"MERGE (e)-[r:{ANCHOR_TYPE} {{relation: $rel}}]->(k) "
             "ON CREATE SET r.tenantId = $tenant, r.createdAt = $ca RETURN old IS NULL AS created")
        rows = self._write(q, tenant=anchor.tenant_id, ev=anchor.evidence_node_id, kn=anchor.knowledge_node_id,
                           rel=anchor.relation.value, ca=anchor.created_at)
        if not rows:
            raise ValueError("anchor endpoints must exist in the same tenant (evidence → engineering)")
        return bool(rows[0]["created"])

    def list_anchors(self, tenant_id: str, evidence_node_ids: Sequence[str] | None = None,
                     knowledge_node_ids: Sequence[str] | None = None) -> list[KgAnchor]:
        where = ["r.tenantId = $tenant"]
        params: dict[str, Any] = {"tenant": tenant_id}
        if evidence_node_ids is not None:
            where.append("e.nodeId IN $ev")
            params["ev"] = list(evidence_node_ids)
        if knowledge_node_ids is not None:
            where.append("k.nodeId IN $kn")
            params["kn"] = list(knowledge_node_ids)
        q = (f"MATCH (e:KgNode {{tenantId: $tenant}})-[r:{ANCHOR_TYPE}]->(k:KgNode {{tenantId: $tenant}}) "
             f"WHERE {' AND '.join(where)} RETURN e.nodeId AS ev, k.nodeId AS kn, r.relation AS rel, r.createdAt AS ca")
        out = [KgAnchor(tenant_id=tenant_id, evidence_node_id=r["ev"], knowledge_node_id=r["kn"],
                        relation=AnchorRelation(r["rel"]), created_at=r["ca"]) for r in self._read(q, **params)]
        return sorted(out, key=lambda a: (a.evidence_node_id, a.knowledge_node_id, a.relation.value))

    # ---- traversal (variable-length Cypher) -----------------------------------------------------------------------
    def traverse(self, tenant_id: str, start_ids: Sequence[str], rels: Sequence[EdgeRel] | None, direction: Direction,
                 depth: int, valid_at: str) -> list[TraverseHit]:
        depth = int(depth)
        if depth < 1 or not start_ids:
            return []
        types = "|".join(_rels(rels))
        pattern = {"out": f"-[:{types}*1..{depth}]->", "in": f"<-[:{types}*1..{depth}]-",
                   "both": f"-[:{types}*1..{depth}]-"}[direction]
        q = (f"MATCH (s:KgNode {{tenantId: $tenant}}) WHERE s.nodeId IN $starts "
             f"MATCH p = (s){pattern}(n:KgNode {{tenantId: $tenant}}) "
             "WHERE NOT n.nodeId IN $starts "
             f"AND all(r IN relationships(p) WHERE r.tenantId = $tenant AND {_VALID.format(v='r')}) "
             f"AND all(x IN tail(nodes(p)) WHERE x.tenantId = $tenant AND {_VALID.format(v='x')}) "
             "RETURN n.nodeId AS id, min(length(p)) AS depth")
        rows = self._read(q, tenant=tenant_id, starts=list(start_ids), at=valid_at)
        return sorted((TraverseHit(r["id"], int(r["depth"])) for r in rows), key=lambda h: (h.depth, h.node_id))
