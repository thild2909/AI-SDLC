"""In-memory KgStore with behaviour identical to the Postgres store (shared contract tests)."""
from __future__ import annotations

import threading
from collections.abc import Sequence

from .model import (
    Direction,
    EdgeFilter,
    KgAnchor,
    KgEdge,
    KgNode,
    NodeFilter,
    TraverseHit,
    edge_order,
    is_valid_at,
    json_contains,
    node_order,
)
from .vocabulary import EdgeRel, NodeKind


class InMemoryKgStore:
    def __init__(self) -> None:
        self._nodes: dict[str, KgNode] = {}
        self._identity: dict[tuple[str, NodeKind, str], str] = {}
        self._edges: dict[tuple[str, str, EdgeRel], KgEdge] = {}
        self._anchors: dict[tuple[str, str, str], KgAnchor] = {}
        self._lock = threading.RLock()

    def _own(self, tenant_id: str, node_id: str) -> KgNode | None:
        n = self._nodes.get(node_id)
        return n if n is not None and n.tenant_id == tenant_id else None

    def get_node(self, tenant_id: str, node_id: str) -> KgNode | None:
        return self._own(tenant_id, node_id)

    def get_nodes(self, tenant_id: str, node_ids: Sequence[str]) -> list[KgNode]:
        out = [n for i in set(node_ids) if (n := self._own(tenant_id, i)) is not None]
        return sorted(out, key=node_order)

    def find_by_identity(self, tenant_id: str, kind: NodeKind, identity_key: str) -> KgNode | None:
        nid = self._identity.get((tenant_id, kind, identity_key))
        return self._own(tenant_id, nid) if nid else None

    def find_nodes(self, tenant_id: str, f: NodeFilter) -> list[KgNode]:
        out: list[KgNode] = []
        for n in self._nodes.values():
            if n.tenant_id != tenant_id:
                continue
            if f.kinds is not None and n.kind not in f.kinds:
                continue
            if f.identity_prefix is not None and not n.identity_key.startswith(f.identity_prefix):
                continue
            if f.project_id is not None and n.project_id != f.project_id:
                continue
            if f.props_contain and not json_contains(n.props, f.props_contain):
                continue
            if f.valid_at is not None and not is_valid_at(n.valid_from, n.valid_until, f.valid_at):
                continue
            out.append(n)
        return sorted(out, key=node_order)

    def insert_node(self, node: KgNode) -> bool:
        with self._lock:
            k = (node.tenant_id, node.kind, node.identity_key)
            if k in self._identity or node.node_id in self._nodes:
                return False
            self._nodes[node.node_id] = node
            self._identity[k] = node.node_id
            return True

    def update_node(self, node: KgNode) -> None:
        with self._lock:
            cur = self._own(node.tenant_id, node.node_id)
            if cur is None:
                raise KeyError(f"node {node.node_id} not found")
            if cur.identity_key != node.identity_key or cur.kind != node.kind:
                raise ValueError("identity of a node is immutable")
            self._nodes[node.node_id] = node

    def get_edge(self, tenant_id: str, from_id: str, to_id: str, rel: EdgeRel) -> KgEdge | None:
        e = self._edges.get((from_id, to_id, rel))
        return e if e is not None and e.tenant_id == tenant_id else None

    def put_edge(self, edge: KgEdge) -> None:
        if edge.from_id == edge.to_id:
            raise ValueError("self loops are not allowed")
        with self._lock:
            if self._own(edge.tenant_id, edge.from_id) is None or self._own(edge.tenant_id, edge.to_id) is None:
                raise ValueError("edge endpoints must exist in the same tenant")
            self._edges[(edge.from_id, edge.to_id, edge.rel)] = edge

    def list_edges(self, tenant_id: str, f: EdgeFilter) -> list[KgEdge]:
        out: list[KgEdge] = []
        for e in self._edges.values():
            if e.tenant_id != tenant_id:
                continue
            if f.from_ids is not None and e.from_id not in f.from_ids:
                continue
            if f.to_ids is not None and e.to_id not in f.to_ids:
                continue
            if f.rels is not None and e.rel not in f.rels:
                continue
            if f.valid_at is not None and not is_valid_at(e.valid_from, e.valid_until, f.valid_at):
                continue
            out.append(e)
        return sorted(out, key=edge_order)

    def put_anchor(self, anchor: KgAnchor) -> bool:
        k = (anchor.evidence_node_id, anchor.knowledge_node_id, anchor.relation.value)
        with self._lock:
            if k in self._anchors:
                return False
            if (self._own(anchor.tenant_id, anchor.evidence_node_id) is None
                    or self._own(anchor.tenant_id, anchor.knowledge_node_id) is None):
                raise ValueError("anchor endpoints must exist in the same tenant")
            self._anchors[k] = anchor
            return True

    def list_anchors(self, tenant_id: str, evidence_node_ids: Sequence[str] | None = None,
                     knowledge_node_ids: Sequence[str] | None = None) -> list[KgAnchor]:
        out = [a for a in self._anchors.values() if a.tenant_id == tenant_id
               and (evidence_node_ids is None or a.evidence_node_id in evidence_node_ids)
               and (knowledge_node_ids is None or a.knowledge_node_id in knowledge_node_ids)]
        return sorted(out, key=lambda a: (a.evidence_node_id, a.knowledge_node_id, a.relation.value))

    def traverse(self, tenant_id: str, start_ids: Sequence[str], rels: Sequence[EdgeRel] | None, direction: Direction,
                 depth: int, valid_at: str) -> list[TraverseHit]:
        starts = {s for s in start_ids if self._own(tenant_id, s) is not None}
        best: dict[str, int] = {s: 0 for s in starts}
        frontier = set(starts)
        edges = [e for e in self._edges.values() if e.tenant_id == tenant_id
                 and is_valid_at(e.valid_from, e.valid_until, valid_at) and (rels is None or e.rel in rels)]
        for d in range(1, depth + 1):
            if not frontier:
                break
            nxt: set[str] = set()
            for e in edges:
                hops: list[str] = []
                if direction in ("out", "both") and e.from_id in frontier:
                    hops.append(e.to_id)
                if direction in ("in", "both") and e.to_id in frontier:
                    hops.append(e.from_id)
                for h in hops:
                    n = self._own(tenant_id, h)
                    if n is None or h in best or not is_valid_at(n.valid_from, n.valid_until, valid_at):
                        continue
                    best[h] = d
                    nxt.add(h)
            frontier = nxt
        hits = [TraverseHit(nid, d) for nid, d in best.items() if nid not in starts]
        return sorted(hits, key=lambda h: (h.depth, h.node_id))
