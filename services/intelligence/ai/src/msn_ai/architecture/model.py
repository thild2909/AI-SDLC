"""Typed architecture models (Pydantic v2) shared over the wire with the platform and the console.

Wire JSON of a diagram model (keys are fixed; `from` is aliased):
  { "nodes": [{"id", "label", "type", "technology"?, "description"?, "group"?, "attributes": {}, "tags": []}],
    "edges": [{"id", "from", "to", "label"?, "type"?, "order"?, "attributes": {}}],
    "attributes": {} }
Serialize with `DiagramModel.to_wire()` (by_alias, exclude None).
"""
from __future__ import annotations

import re
from typing import Any, Literal

from pydantic import AliasChoices, BaseModel, ConfigDict, Field, field_validator, model_validator

DiagramKind = Literal["c4_context", "c4_container", "c4_component", "sequence", "dataflow", "erd", "api", "deployment"]
DIAGRAM_KINDS: tuple[str, ...] = ("c4_context", "c4_container", "c4_component", "sequence", "dataflow", "erd", "api",
                                  "deployment")
#: kinds the deterministic repo extractors produce / the LLM drafting step produces
REPO_KINDS: tuple[str, ...] = ("erd", "api", "c4_container")
DRAFT_KINDS: tuple[str, ...] = ("c4_context", "c4_container", "c4_component", "sequence", "dataflow", "deployment")

ID_RE = re.compile(r"^[A-Za-z0-9_.:/@<>()\-,\[\]]{1,200}$")
MAX_NODES = 2000
MAX_EDGES = 5000
MAX_LABEL = 300
MAX_DESCRIPTION = 4000

_C4 = ("person", "system", "external_system", "container", "component", "database", "queue")
#: soft vocabulary of node / edge types per kind (unknown types are allowed; see `unknown_types`)
NODE_TYPES: dict[str, tuple[str, ...]] = {
    "c4_context": _C4, "c4_container": _C4, "c4_component": _C4,
    "sequence": ("participant", "person", "system", "container", "component", "database", "queue"),
    "dataflow": ("process", "datastore", "external"),
    "erd": ("table",),
    "api": ("service", "message", "enum"),
    "deployment": ("node", "container", "database", "queue"),
}
EDGE_TYPES: dict[str, tuple[str, ...]] = {
    "c4_context": ("uses",), "c4_container": ("uses", "grpc", "http", "reads", "writes"), "c4_component": ("uses", "calls"),
    "sequence": ("sync", "async", "reply"), "dataflow": ("flow",), "erd": ("fk",),
    "api": ("request", "response", "field"), "deployment": ("network", "uses"),
}

_SLUG_RE = re.compile(r"[^A-Za-z0-9_.:/@\-]+")


def slug(text: str, prefix: str = "") -> str:
    """Deterministic id from free text (used to re-slug model-produced ids)."""
    s = _SLUG_RE.sub("-", text.strip()).strip("-").lower()[: 200 - len(prefix)] or "x"
    return f"{prefix}{s}"


def clip(v: str | None, n: int) -> str | None:
    if v is None:
        return None
    return v if len(v) <= n else v[: n - 1] + "…"


class Node(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    id: str
    label: str = Field(min_length=1)
    type: str = Field(min_length=1, max_length=64)
    technology: str | None = None
    description: str | None = None
    group: str | None = None
    attributes: dict[str, Any] = Field(default_factory=dict)
    tags: list[str] = Field(default_factory=list)

    @field_validator("id")
    @classmethod
    def _id(cls, v: str) -> str:
        if not ID_RE.match(v):
            raise ValueError(f"invalid node id {v!r}")
        return v

    @field_validator("label")
    @classmethod
    def _label(cls, v: str) -> str:
        if len(v) > MAX_LABEL:
            raise ValueError(f"label longer than {MAX_LABEL} chars")
        return v

    @field_validator("description")
    @classmethod
    def _desc(cls, v: str | None) -> str | None:
        if v is not None and len(v) > MAX_DESCRIPTION:
            raise ValueError(f"description longer than {MAX_DESCRIPTION} chars")
        return v

    @field_validator("technology", "group")
    @classmethod
    def _short(cls, v: str | None) -> str | None:
        if v is not None and len(v) > MAX_LABEL:
            raise ValueError(f"longer than {MAX_LABEL} chars")
        return v


class Edge(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    id: str
    from_: str = Field(validation_alias=AliasChoices("from", "from_"), serialization_alias="from")
    to: str
    label: str | None = None
    type: str | None = Field(default=None, max_length=64)
    order: int | None = None
    attributes: dict[str, Any] = Field(default_factory=dict)

    @field_validator("id", "from_", "to")
    @classmethod
    def _id(cls, v: str) -> str:
        if not ID_RE.match(v):
            raise ValueError(f"invalid id {v!r}")
        return v

    @field_validator("label")
    @classmethod
    def _label(cls, v: str | None) -> str | None:
        if v is not None and len(v) > MAX_LABEL:
            raise ValueError(f"label longer than {MAX_LABEL} chars")
        return v


class DiagramModel(BaseModel):
    model_config = ConfigDict(extra="forbid")
    nodes: list[Node] = Field(default_factory=list, max_length=MAX_NODES)
    edges: list[Edge] = Field(default_factory=list, max_length=MAX_EDGES)
    attributes: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _refs(self) -> DiagramModel:
        ids = [n.id for n in self.nodes]
        dup = sorted({i for i in ids if ids.count(i) > 1})
        if dup:
            raise ValueError(f"duplicate node ids: {dup[:10]}")
        eids = [e.id for e in self.edges]
        edup = sorted({i for i in eids if eids.count(i) > 1})
        if edup:
            raise ValueError(f"duplicate edge ids: {edup[:10]}")
        known = set(ids)
        bad = [e.id for e in self.edges if e.from_ not in known or e.to not in known]
        if bad:
            raise ValueError(f"edges reference unknown nodes: {bad[:10]}")
        return self

    def to_wire(self) -> dict[str, Any]:
        return self.model_dump(by_alias=True, exclude_none=True, mode="json")

    def unknown_types(self, kind: str) -> list[str]:
        nt = NODE_TYPES.get(kind, ())
        et = EDGE_TYPES.get(kind, ())
        out = {f"node:{n.type}" for n in self.nodes if n.type not in nt}
        out |= {f"edge:{e.type}" for e in self.edges if e.type and e.type not in et}
        return sorted(out)


class Diagram(BaseModel):
    model_config = ConfigDict(extra="forbid")
    key: str = Field(pattern=r"^[A-Za-z0-9_.:\-]{1,120}$")
    kind: DiagramKind
    title: str = Field(min_length=1, max_length=MAX_LABEL)
    model: DiagramModel
    mermaid: str = ""
    sources: list[str] = Field(default_factory=list)

    def to_wire(self) -> dict[str, Any]:
        return {"key": self.key, "kind": self.kind, "title": self.title, "model": self.model.to_wire(),
                "mermaid": self.mermaid, "sources": list(self.sources)}


class CodeLink(BaseModel):
    component_key: str
    repo: str
    paths: list[str] = Field(default_factory=list)
    owners: list[str] = Field(default_factory=list)
    source: Literal["extractor", "kg", "agent"] = "extractor"


class AdrOption(BaseModel):
    title: str = Field(min_length=1, max_length=MAX_LABEL)
    pros: list[str] = Field(default_factory=list, max_length=20)
    cons: list[str] = Field(default_factory=list, max_length=20)


class AdrDraft(BaseModel):
    title: str = Field(min_length=1, max_length=MAX_LABEL)
    context: str = Field(min_length=1, max_length=8000)
    options: list[AdrOption] = Field(default_factory=list, max_length=10)
    decision: str = Field(min_length=1, max_length=8000)
    consequences: str = Field(default="", max_length=8000)
    work_item_ids: list[str] = Field(default_factory=list)


class ArchitectureDraft(BaseModel):
    diagrams: list[Diagram] = Field(default_factory=list)
    links: list[CodeLink] = Field(default_factory=list)
    adrs: list[AdrDraft] = Field(default_factory=list)
    summary: str = ""
    warnings: list[str] = Field(default_factory=list)
    generator: str = ""
    source_digest: str = ""


__all__ = ["DIAGRAM_KINDS", "DRAFT_KINDS", "EDGE_TYPES", "NODE_TYPES", "REPO_KINDS", "AdrDraft", "AdrOption",
           "ArchitectureDraft", "CodeLink", "Diagram", "DiagramKind", "DiagramModel", "Edge", "Node", "clip", "slug"]
