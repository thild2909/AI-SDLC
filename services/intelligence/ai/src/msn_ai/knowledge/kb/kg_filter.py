"""Role × SDLC-domain filtering of Knowledge Graph nodes and facts (docs/modules/knowledge.md).

A KG node's domain is its `sdlc_domain` (kg.nodes column added by migration 0050, written by PgKgStore.insert_node) or,
when null / absent, `domains.domain_for_kind(kind)`. Nodes whose domain the role may not read are dropped; a fact
(edge) is dropped when EITHER endpoint is unreadable, so a fact never leaks the other end. Nodes with no SDLC domain
(cross-SDLC kinds such as evidence / execution nodes) are kept by default (`keep_unclassified=True`).
"""
from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping, Sequence
from typing import Any, TypeVar

from psycopg_pool import ConnectionPool

from .domains import SdlcDomain, domain_for_kind

T = TypeVar("T")
DomainLookup = Mapping[str, "str | SdlcDomain | None"] | Callable[[str], "str | SdlcDomain | None"]


def _get(obj: Any, name: str) -> Any:
    if isinstance(obj, Mapping):
        return obj.get(name)
    return getattr(obj, name, None)


def _as_domain(v: Any) -> SdlcDomain | None:
    if v is None or v == "":
        return None
    try:
        return SdlcDomain(str(getattr(v, "value", v)))
    except ValueError:
        return None


def _kind_domain(kind: Any) -> SdlcDomain | None:
    return domain_for_kind(str(getattr(kind, "value", kind))) if kind is not None else None


def node_domain(node: Any) -> SdlcDomain | None:
    """`sdlc_domain` attribute / key / props entry, else the kind mapping."""
    d = _as_domain(_get(node, "sdlc_domain"))
    if d is None:
        props = _get(node, "props")
        if isinstance(props, Mapping):
            d = _as_domain(props.get("sdlc_domain"))
    return d if d is not None else _kind_domain(_get(node, "kind"))


def _readable(readable: Iterable[str | SdlcDomain]) -> frozenset[SdlcDomain]:
    return frozenset(d for d in (_as_domain(x) for x in readable) if d is not None)


def _allowed(d: SdlcDomain | None, ok: frozenset[SdlcDomain], keep_unclassified: bool) -> bool:
    return keep_unclassified if d is None else d in ok


def filter_nodes[T](nodes: Iterable[T], readable: Iterable[str | SdlcDomain], *,
                 keep_unclassified: bool = True) -> list[T]:
    ok = _readable(readable)
    return [n for n in nodes if _allowed(node_domain(n), ok, keep_unclassified)]


def _lookup(lookup: DomainLookup | None, node_id: Any) -> SdlcDomain | None:
    if lookup is None or node_id is None:
        return None
    v = lookup(node_id) if callable(lookup) else lookup.get(node_id)
    return _as_domain(v)


def filter_facts[T](facts: Iterable[T], readable: Iterable[str | SdlcDomain], *, domain_of: DomainLookup | None = None,
                 keep_unclassified: bool = True) -> list[T]:
    """Facts with `from_kind`/`to_kind` (knowledge.graph.GraphFact) are classified by kind; facts with only ids
    (context.types.GraphFact) need `domain_of` (node id → domain, e.g. from `pg_node_domains`)."""
    ok = _readable(readable)
    out: list[T] = []
    for f in facts:
        ends = []
        for side in ("from", "to"):
            d = _lookup(domain_of, _get(f, f"{side}_id"))
            if d is None:
                d = _kind_domain(_get(f, f"{side}_kind"))
            ends.append(d)
        if all(_allowed(d, ok, keep_unclassified) for d in ends):
            out.append(f)
    return out


def pg_node_domains(tenant_id: str, node_ids: Sequence[str], pool: ConnectionPool | None = None) -> dict[str, str | None]:
    """node id → SDLC domain (column, else kind mapping) for the tenant's nodes (RLS via tenant_tx)."""
    from msn_ai.core.db import tenant_tx

    if not node_ids:
        return {}
    with tenant_tx(tenant_id, pool) as conn, conn.cursor() as cur:
        cur.execute("SELECT node_id, kind, sdlc_domain FROM kg.nodes WHERE tenant_id = %s AND node_id = ANY(%s::text[])",
                    (tenant_id, sorted(set(node_ids))))
        rows = cur.fetchall()
    out: dict[str, str | None] = {}
    for r in rows:
        rr: Any = r
        nid, kind, dom = (rr["node_id"], rr["kind"], rr["sdlc_domain"]) if isinstance(rr, Mapping) else rr
        d = _as_domain(dom) or domain_for_kind(kind)
        out[nid] = d.value if d else None
    return out


class RoleFilteredGraphProvider:
    """Wraps a graph provider (`neighbors(node_id, rels, depth)`) and drops facts outside the role's readable domains.
    Build one per (tenant, role), e.g. `RoleFilteredGraphProvider(inner, access.readable(tenant, role))`."""

    def __init__(self, inner: Any, readable: Iterable[str | SdlcDomain], *, domain_of: DomainLookup | None = None,
                 keep_unclassified: bool = True) -> None:
        self.inner = inner
        self.readable = _readable(readable)
        self.domain_of = domain_of
        self.keep_unclassified = keep_unclassified

    def neighbors(self, node_id: str, rels: list[str] | None, depth: int) -> list[Any]:
        facts = self.inner.neighbors(node_id, rels, depth)
        return filter_facts(facts, self.readable, domain_of=self.domain_of, keep_unclassified=self.keep_unclassified)


__all__ = ["RoleFilteredGraphProvider", "filter_facts", "filter_nodes", "node_domain", "pg_node_domains"]
