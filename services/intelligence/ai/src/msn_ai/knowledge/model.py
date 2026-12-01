"""KG data model, store port and shared helpers (timestamps, errors)."""
from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field

from .vocabulary import AnchorRelation, EdgeRel, EdgeSource, KgGraph, NodeKind

ErrorCodeStr = Literal["BAD_INPUT", "NOT_FOUND", "POLICY_DENY", "INTERNAL", "CONFLICT"]


class KgError(Exception):
    """Domain error with a contracts ErrorCode (mapped to gRPC status by the servicer)."""

    def __init__(self, code: ErrorCodeStr, message: str) -> None:
        super().__init__(message)
        self.code: ErrorCodeStr = code


# ---- time -------------------------------------------------------------------------------------------------------
Clock = Callable[[], datetime]


def system_clock() -> datetime:
    return datetime.now(UTC)


def iso(dt: datetime) -> str:
    """Fixed-width UTC ISO-8601 with milliseconds (lexicographic order == chronological order)."""
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.astimezone(UTC).microsecond // 1000:03d}Z"


def norm_iso(value: str) -> str:
    try:
        dt = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError as exc:
        raise KgError("BAD_INPUT", f"invalid timestamp '{value}'") from exc
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return iso(dt)


# ---- entities ---------------------------------------------------------------------------------------------------
class KgNode(BaseModel):
    model_config = ConfigDict(frozen=True)

    node_id: str
    tenant_id: str
    project_id: str | None = None
    graph: KgGraph
    kind: NodeKind
    identity_key: str
    props: dict[str, Any] = Field(default_factory=dict)
    state: str | None = None
    valid_from: str
    valid_until: str | None = None
    created_at: str
    updated_at: str


class KgEdge(BaseModel):
    model_config = ConfigDict(frozen=True)

    tenant_id: str
    from_id: str
    to_id: str
    rel: EdgeRel
    source: EdgeSource
    observed_at: str
    valid_from: str
    valid_until: str | None = None


class KgAnchor(BaseModel):
    model_config = ConfigDict(frozen=True)

    tenant_id: str
    evidence_node_id: str
    knowledge_node_id: str
    relation: AnchorRelation
    created_at: str


def is_valid_at(valid_from: str, valid_until: str | None, at: str) -> bool:
    return valid_from <= at and (valid_until is None or valid_until > at)


Direction = Literal["out", "in", "both"]


@dataclass(frozen=True)
class NodeFilter:
    kinds: Sequence[NodeKind] | None = None
    identity_prefix: str | None = None
    project_id: str | None = None
    props_contain: dict[str, Any] | None = None
    valid_at: str | None = None  # None = include expired


@dataclass(frozen=True)
class EdgeFilter:
    from_ids: Sequence[str] | None = None
    to_ids: Sequence[str] | None = None
    rels: Sequence[EdgeRel] | None = None
    valid_at: str | None = None


@dataclass(frozen=True)
class TraverseHit:
    node_id: str
    depth: int


class KgStore(Protocol):
    """Persistence port. Implementations MUST behave identically (shared contract tests) and MUST scope every
    operation by tenant: a node/edge/anchor of another tenant is invisible and can never be linked."""

    def get_node(self, tenant_id: str, node_id: str) -> KgNode | None: ...
    def get_nodes(self, tenant_id: str, node_ids: Sequence[str]) -> list[KgNode]: ...
    def find_by_identity(self, tenant_id: str, kind: NodeKind, identity_key: str) -> KgNode | None: ...
    def find_nodes(self, tenant_id: str, f: NodeFilter) -> list[KgNode]: ...
    def insert_node(self, node: KgNode) -> bool:
        """Insert unless (tenant, kind, identity_key) exists; False on conflict (caller merges)."""
        ...
    def update_node(self, node: KgNode) -> None: ...
    def get_edge(self, tenant_id: str, from_id: str, to_id: str, rel: EdgeRel) -> KgEdge | None: ...
    def put_edge(self, edge: KgEdge) -> None: ...
    def list_edges(self, tenant_id: str, f: EdgeFilter) -> list[KgEdge]: ...
    def put_anchor(self, anchor: KgAnchor) -> bool: ...
    def list_anchors(self, tenant_id: str, evidence_node_ids: Sequence[str] | None = None,
                     knowledge_node_ids: Sequence[str] | None = None) -> list[KgAnchor]: ...
    def traverse(self, tenant_id: str, start_ids: Sequence[str], rels: Sequence[EdgeRel] | None, direction: Direction,
                 depth: int, valid_at: str) -> list[TraverseHit]:
        """Bounded traversal; nodes AND edges valid at `valid_at`; min depth per reached node; start nodes excluded;
        sorted by (depth, node_id)."""
        ...


def json_contains(container: Any, contained: Any) -> bool:
    """Equivalent of Postgres `jsonb @>` for plain JSON values."""
    if isinstance(contained, list):
        return isinstance(container, list) and all(any(json_contains(x, c) for x in container) for c in contained)
    if isinstance(contained, dict):
        return isinstance(container, dict) and all(k in container and json_contains(container[k], v)
                                                   for k, v in contained.items())
    return bool(container == contained)


def node_order(n: KgNode) -> tuple[str, str]:
    return (n.kind.value, n.identity_key)


def edge_order(e: KgEdge) -> tuple[str, str, str]:
    return (e.from_id, e.to_id, e.rel.value)
