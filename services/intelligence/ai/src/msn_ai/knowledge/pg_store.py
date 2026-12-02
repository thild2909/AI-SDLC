"""PostgreSQL KgStore (schema: db/postgres/migrations/0008_kg.sql + 0024_knowledge_graph.sql). Replaces the former
Neo4j store with identical behaviour (shared contract tests in tests/knowledge).

Mapping
- Node: row in kg.nodes (graph = engineering | evidence, kind, identity_key, props jsonb, validity window, name).
- Edge: row in kg.edges keyed (from_id, to_id, rel); rel is the closed EdgeRel vocabulary.
- Anchor: row in kg.anchors keyed (evidence_node_id, knowledge_node_id, relation); evidence node → engineering node.

Tenant isolation: every statement runs in `tenant_tx` (RLS, role aeip_app) AND binds `tenant_id` explicitly; edges and
anchors reference endpoints via (tenant_id, node_id) foreign keys, so a cross-tenant link is impossible even if the
service layer is bypassed. Timestamps are stored as timestamptz and exchanged as the contract's fixed-width ISO strings
(model.iso, millisecond precision => exact round trip, same ordering). Traversal is a bounded `WITH RECURSIVE` breadth
walk (min depth per reached node).
"""
from __future__ import annotations

import json
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from datetime import datetime
from typing import Any, cast

from psycopg import Connection
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool

from msn_ai.core.db import connect_kwargs, tenant_tx

from .model import (
    Direction,
    EdgeFilter,
    KgAnchor,
    KgEdge,
    KgNode,
    NodeFilter,
    TraverseHit,
    edge_order,
    iso,
    json_contains,
    node_order,
)
from .vocabulary import AnchorRelation, EdgeRel, EdgeSource, KgGraph, NodeKind

Row = dict[str, Any]
_ALL_RELS = [r.value for r in EdgeRel]
_NODE_COLS = ("node_id, tenant_id, project_id, graph, kind, identity_key, props, state, valid_from, valid_until, "
              "created_at, updated_at")
_EDGE_COLS = "tenant_id, from_id, to_id, rel, source, observed_at, valid_from, valid_until"
_VALID = ("{v}.valid_from <= %(at)s::timestamptz "
          "AND ({v}.valid_until IS NULL OR {v}.valid_until > %(at)s::timestamptz)")


def _rels(rels: Sequence[EdgeRel] | None) -> list[str]:
    return [EdgeRel(r).value for r in rels] if rels is not None else list(_ALL_RELS)


def _display_name(n: KgNode) -> str:
    for k in ("name", "term", "path", "title"):
        v = n.props.get(k)
        if isinstance(v, str) and v:
            return v
    return n.identity_key


def _ts(v: datetime | str | None) -> str | None:
    return None if v is None else v if isinstance(v, str) else iso(v)


def _ts_req(v: datetime | str) -> str:
    return v if isinstance(v, str) else iso(v)


def _props(v: Any) -> dict[str, Any]:
    if v is None:
        return {}
    return cast(dict[str, Any], json.loads(v) if isinstance(v, str) else v)


def _to_node(r: Row) -> KgNode:
    return KgNode(
        node_id=r["node_id"], tenant_id=r["tenant_id"], project_id=r["project_id"], graph=KgGraph(r["graph"]),
        kind=NodeKind(r["kind"]), identity_key=r["identity_key"], props=_props(r["props"]), state=r["state"],
        valid_from=_ts_req(r["valid_from"]), valid_until=_ts(r["valid_until"]), created_at=_ts_req(r["created_at"]),
        updated_at=_ts_req(r["updated_at"]),
    )


def _to_edge(r: Row) -> KgEdge:
    return KgEdge(tenant_id=r["tenant_id"], from_id=r["from_id"], to_id=r["to_id"], rel=EdgeRel(r["rel"]),
                  source=EdgeSource(r["source"]), observed_at=_ts_req(r["observed_at"]),
                  valid_from=_ts_req(r["valid_from"]), valid_until=_ts(r["valid_until"]))


class PgKgStore:
    def __init__(self, pool: ConnectionPool | None = None) -> None:
        self._pool = pool  # None = the process-wide pool from msn_ai.core.db (MSN_DATABASE_URL)
        self._owns_pool = False

    @classmethod
    def connect(cls, url: str, *, min_size: int = 1, max_size: int = 10) -> PgKgStore:
        store = cls(ConnectionPool(url, min_size=min_size, max_size=max_size, kwargs={"row_factory": dict_row, **connect_kwargs(url)},
                                   open=True))
        store._owns_pool = True
        return store

    def close(self) -> None:
        if self._owns_pool and self._pool is not None:
            self._pool.close()

    # ---- low level ------------------------------------------------------------------------------------------------
    @contextmanager
    def _tx(self, tenant_id: str) -> Iterator[Connection[Any]]:
        with tenant_tx(tenant_id, self._pool) as conn:
            yield conn

    @staticmethod
    def _q(conn: Connection[Any], sql: str, params: Any = None) -> list[Row]:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(cast(Any, sql), params)
            return cur.fetchall() if cur.description else []

    def _read(self, tenant_id: str, sql: str, params: Any = None) -> list[Row]:
        with self._tx(tenant_id) as conn:
            return self._q(conn, sql, params)

    def purge_tenant(self, tenant_id: str) -> int:
        """Tenant offboarding / test cleanup: delete every anchor, edge and node of one tenant."""
        with self._tx(tenant_id) as conn:
            self._q(conn, "DELETE FROM kg.anchors WHERE tenant_id = %s", (tenant_id,))
            self._q(conn, "DELETE FROM kg.edges WHERE tenant_id = %s", (tenant_id,))
            rows = self._q(conn, "DELETE FROM kg.nodes WHERE tenant_id = %s RETURNING node_id", (tenant_id,))
        return len(rows)

    # ---- nodes ----------------------------------------------------------------------------------------------------
    def get_node(self, tenant_id: str, node_id: str) -> KgNode | None:
        rows = self._read(tenant_id, f"SELECT {_NODE_COLS} FROM kg.nodes WHERE tenant_id = %s AND node_id = %s",
                          (tenant_id, node_id))
        return _to_node(rows[0]) if rows else None

    def get_nodes(self, tenant_id: str, node_ids: Sequence[str]) -> list[KgNode]:
        if not node_ids:
            return []
        rows = self._read(tenant_id,
                          f"SELECT {_NODE_COLS} FROM kg.nodes WHERE tenant_id = %s AND node_id = ANY(%s::text[])",
                          (tenant_id, sorted(set(node_ids))))
        return sorted((_to_node(r) for r in rows), key=node_order)

    def find_by_identity(self, tenant_id: str, kind: NodeKind, identity_key: str) -> KgNode | None:
        rows = self._read(tenant_id, f"SELECT {_NODE_COLS} FROM kg.nodes "
                                     "WHERE tenant_id = %s AND kind = %s AND identity_key = %s",
                          (tenant_id, NodeKind(kind).value, identity_key))
        return _to_node(rows[0]) if rows else None

    def find_nodes(self, tenant_id: str, f: NodeFilter) -> list[KgNode]:
        where = ["n.tenant_id = %(tenant)s"]
        params: dict[str, Any] = {"tenant": tenant_id}
        if f.kinds is not None:
            where.append("n.kind = ANY(%(kinds)s::text[])")
            params["kinds"] = [NodeKind(k).value for k in f.kinds]
        if f.identity_prefix is not None:
            where.append("starts_with(n.identity_key, %(prefix)s)")
            params["prefix"] = f.identity_prefix
        if f.project_id is not None:
            where.append("n.project_id = %(project)s")
            params["project"] = f.project_id
        if f.valid_at is not None:
            where.append(_VALID.format(v="n"))
            params["at"] = f.valid_at
        rows = self._read(tenant_id, f"SELECT {_NODE_COLS} FROM kg.nodes n WHERE {' AND '.join(where)}", params)
        nodes = [_to_node(r) for r in rows]
        if f.props_contain:  # same semantics as the in-memory store (model.json_contains)
            nodes = [n for n in nodes if json_contains(n.props, f.props_contain)]
        return sorted(nodes, key=node_order)

    def insert_node(self, node: KgNode) -> bool:
        from .kb.domains import domain_for_kind  # SDLC knowledge domain (0050; docs/modules/knowledge.md)

        domain = domain_for_kind(node.kind.value)
        q = (f"INSERT INTO kg.nodes ({_NODE_COLS}, name, sdlc_domain) VALUES "
             "(%s, %s, %s, %s, %s, %s, %s, %s, %s::timestamptz, %s::timestamptz, %s::timestamptz, %s::timestamptz, %s, "
             "%s) ON CONFLICT DO NOTHING RETURNING node_id")
        with self._tx(node.tenant_id) as conn:
            rows = self._q(conn, q, (
                node.node_id, node.tenant_id, node.project_id, node.graph.value, node.kind.value, node.identity_key,
                Jsonb(node.props), node.state, node.valid_from, node.valid_until, node.created_at, node.updated_at,
                _display_name(node), domain.value if domain else None))
        return bool(rows)  # False = node_id collision or identity already present (caller merges)

    def update_node(self, node: KgNode) -> None:
        with self._tx(node.tenant_id) as conn:
            rows = self._q(conn, (
                "UPDATE kg.nodes SET project_id = %s, props = %s, state = %s, valid_from = %s::timestamptz, "
                "valid_until = %s::timestamptz, updated_at = %s::timestamptz, name = %s WHERE tenant_id = %s AND node_id = %s AND kind = %s AND identity_key = %s "
                "RETURNING node_id"), (
                node.project_id, Jsonb(node.props), node.state, node.valid_from, node.valid_until, node.updated_at,
                _display_name(node), node.tenant_id, node.node_id, node.kind.value, node.identity_key))
            if rows:
                return
            exists = self._q(conn, "SELECT 1 FROM kg.nodes WHERE tenant_id = %s AND node_id = %s",
                             (node.tenant_id, node.node_id))
        if exists:
            raise ValueError("identity of a node is immutable")
        raise KeyError(f"node {node.node_id} not found")

    # ---- edges ----------------------------------------------------------------------------------------------------
    def get_edge(self, tenant_id: str, from_id: str, to_id: str, rel: EdgeRel) -> KgEdge | None:
        rows = self._read(tenant_id, f"SELECT {_EDGE_COLS} FROM kg.edges "
                                     "WHERE tenant_id = %s AND from_id = %s AND to_id = %s AND rel = %s",
                          (tenant_id, from_id, to_id, EdgeRel(rel).value))
        return _to_edge(rows[0]) if rows else None

    def put_edge(self, edge: KgEdge) -> None:
        if edge.from_id == edge.to_id:
            raise ValueError("self loops are not allowed")
        q = (f"INSERT INTO kg.edges ({_EDGE_COLS}) "
             "SELECT a.tenant_id, a.node_id, b.node_id, %(rel)s::text, %(source)s::text, %(oa)s::timestamptz, "
             "%(vf)s::timestamptz, %(vu)s::timestamptz "
             "FROM kg.nodes a, kg.nodes b "
             "WHERE a.tenant_id = %(tenant)s AND a.node_id = %(from)s AND b.tenant_id = %(tenant)s AND b.node_id = %(to)s "
             "ON CONFLICT (from_id, to_id, rel) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, source = EXCLUDED.source, "
             "observed_at = EXCLUDED.observed_at, valid_from = EXCLUDED.valid_from, valid_until = EXCLUDED.valid_until "
             "RETURNING from_id")
        with self._tx(edge.tenant_id) as conn:
            rows = self._q(conn, q, {
                "tenant": edge.tenant_id, "from": edge.from_id, "to": edge.to_id, "rel": EdgeRel(edge.rel).value,
                "source": edge.source.value, "oa": edge.observed_at, "vf": edge.valid_from, "vu": edge.valid_until})
        if not rows:
            raise ValueError("edge endpoints must exist in the same tenant")

    def list_edges(self, tenant_id: str, f: EdgeFilter) -> list[KgEdge]:
        where = ["e.tenant_id = %(tenant)s", "e.rel = ANY(%(rels)s::text[])"]
        params: dict[str, Any] = {"tenant": tenant_id, "rels": _rels(f.rels)}
        if f.from_ids is not None:
            where.append("e.from_id = ANY(%(fromIds)s::text[])")
            params["fromIds"] = list(f.from_ids)
        if f.to_ids is not None:
            where.append("e.to_id = ANY(%(toIds)s::text[])")
            params["toIds"] = list(f.to_ids)
        if f.valid_at is not None:
            where.append(_VALID.format(v="e"))
            params["at"] = f.valid_at
        rows = self._read(tenant_id, f"SELECT {_EDGE_COLS} FROM kg.edges e WHERE {' AND '.join(where)}", params)
        return sorted((_to_edge(r) for r in rows), key=edge_order)

    # ---- anchors --------------------------------------------------------------------------------------------------
    def put_anchor(self, anchor: KgAnchor) -> bool:
        params = {"tenant": anchor.tenant_id, "ev": anchor.evidence_node_id, "kn": anchor.knowledge_node_id,
                  "rel": anchor.relation.value, "ca": anchor.created_at}
        with self._tx(anchor.tenant_id) as conn:
            rows = self._q(conn, (
                "INSERT INTO kg.anchors (tenant_id, evidence_node_id, knowledge_node_id, relation, created_at) "
                "SELECT e.tenant_id, e.node_id, k.node_id, %(rel)s::text, %(ca)s::timestamptz FROM kg.nodes e, kg.nodes k "
                "WHERE e.tenant_id = %(tenant)s AND e.node_id = %(ev)s AND e.graph = 'evidence' "
                "AND k.tenant_id = %(tenant)s AND k.node_id = %(kn)s AND k.graph = 'engineering' "
                "ON CONFLICT DO NOTHING RETURNING evidence_node_id"), params)
            if rows:
                return True
            exists = self._q(conn, "SELECT 1 FROM kg.anchors WHERE tenant_id = %(tenant)s AND evidence_node_id = %(ev)s "
                                   "AND knowledge_node_id = %(kn)s AND relation = %(rel)s", params)
        if exists:
            return False
        raise ValueError("anchor endpoints must exist in the same tenant (evidence → engineering)")

    def list_anchors(self, tenant_id: str, evidence_node_ids: Sequence[str] | None = None,
                     knowledge_node_ids: Sequence[str] | None = None) -> list[KgAnchor]:
        where = ["tenant_id = %(tenant)s"]
        params: dict[str, Any] = {"tenant": tenant_id}
        if evidence_node_ids is not None:
            where.append("evidence_node_id = ANY(%(ev)s::text[])")
            params["ev"] = list(evidence_node_ids)
        if knowledge_node_ids is not None:
            where.append("knowledge_node_id = ANY(%(kn)s::text[])")
            params["kn"] = list(knowledge_node_ids)
        rows = self._read(tenant_id, "SELECT evidence_node_id, knowledge_node_id, relation, created_at FROM kg.anchors "
                                     f"WHERE {' AND '.join(where)}", params)
        out = [KgAnchor(tenant_id=tenant_id, evidence_node_id=r["evidence_node_id"],
                        knowledge_node_id=r["knowledge_node_id"], relation=AnchorRelation(r["relation"]),
                        created_at=_ts_req(r["created_at"])) for r in rows]
        return sorted(out, key=lambda a: (a.evidence_node_id, a.knowledge_node_id, a.relation.value))

    # ---- traversal (bounded recursive CTE) ------------------------------------------------------------------------
    def traverse(self, tenant_id: str, start_ids: Sequence[str], rels: Sequence[EdgeRel] | None, direction: Direction,
                 depth: int, valid_at: str) -> list[TraverseHit]:
        depth = int(depth)
        if depth < 1 or not start_ids:
            return []
        out_step = "SELECT e.from_id AS src, e.to_id AS dst FROM live_edges e"
        in_step = "SELECT e.to_id AS src, e.from_id AS dst FROM live_edges e"
        step = {"out": out_step, "in": in_step, "both": f"{out_step} UNION ALL {in_step}"}[direction]
        q = f"""
            WITH RECURSIVE
            live_nodes AS (
              SELECT n.node_id FROM kg.nodes n WHERE n.tenant_id = %(tenant)s AND {_VALID.format(v='n')}),
            live_edges AS (
              SELECT e.from_id, e.to_id FROM kg.edges e
              WHERE e.tenant_id = %(tenant)s AND e.rel = ANY(%(rels)s::text[]) AND {_VALID.format(v='e')}),
            step AS ({step}),
            walk(node_id, depth) AS (
              SELECT n.node_id, 0 FROM kg.nodes n WHERE n.tenant_id = %(tenant)s AND n.node_id = ANY(%(starts)s::text[])
              UNION
              SELECT s.dst, w.depth + 1 FROM walk w
              JOIN step s ON s.src = w.node_id
              JOIN live_nodes ln ON ln.node_id = s.dst
              WHERE w.depth < %(depth)s)
            SELECT node_id, min(depth) AS depth FROM walk
            WHERE depth > 0 AND NOT (node_id = ANY(%(starts)s::text[]))
            GROUP BY node_id"""
        rows = self._read(tenant_id, q, {"tenant": tenant_id, "rels": _rels(rels), "at": valid_at, "depth": depth,
                                         "starts": list(start_ids)})
        return sorted((TraverseHit(r["node_id"], int(r["depth"])) for r in rows), key=lambda h: (h.depth, h.node_id))
