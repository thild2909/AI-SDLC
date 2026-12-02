"""Closed Knowledge Graph vocabulary (docs/08 §8, docs/03 §13).

Node kinds, edge relations, edge provenance and anchor relations are CLOSED sets. The Postgres schema (0008_kg.sql) and
the Postgres schema (db/postgres/migrations/0023, schema kg) store the same values; this module is the single Python source of truth.
"""
from __future__ import annotations

from enum import StrEnum
from typing import Final


class KgGraph(StrEnum):
    ENGINEERING = "engineering"
    EVIDENCE = "evidence"


class NodeKind(StrEnum):
    # engineering graph (stable)
    REPOSITORY = "repository"
    MODULE = "module"
    COMPONENT = "component"
    SERVICE = "service"
    API_ENDPOINT = "api_endpoint"
    DATASTORE = "datastore"
    TABLE = "table"
    DEPENDENCY = "dependency"
    TECHNOLOGY = "technology"
    ADR = "adr"
    REQUIREMENT = "requirement"
    GLOSSARY_TERM = "glossary_term"
    TEAM = "team"
    ENVIRONMENT = "environment"
    # execution evidence graph (per run)
    WORK_ITEM = "work_item"
    SPEC = "spec"
    TASK = "task"
    PLAN = "plan"
    AGENT_RUN = "agent_run"
    TOOL_CALL = "tool_call"
    CODE_CHANGE = "code_change"
    TEST_RUN = "test_run"
    EVIDENCE = "evidence"
    FINDING = "finding"
    UNKNOWN = "unknown"
    HYPOTHESIS = "hypothesis"
    APPROVAL = "approval"
    RELEASE = "release"
    INCIDENT = "incident"
    FAILURE = "failure"
    RECOVERY = "recovery"
    # end-to-end traceability projection (platform domain events, migration 0043)
    PROJECT = "project"
    DESIGN = "design"


ENGINEERING_KINDS: Final[frozenset[NodeKind]] = frozenset({
    NodeKind.REPOSITORY, NodeKind.MODULE, NodeKind.COMPONENT, NodeKind.SERVICE, NodeKind.API_ENDPOINT,
    NodeKind.DATASTORE, NodeKind.TABLE, NodeKind.DEPENDENCY, NodeKind.TECHNOLOGY, NodeKind.ADR,
    NodeKind.REQUIREMENT, NodeKind.GLOSSARY_TERM, NodeKind.TEAM, NodeKind.ENVIRONMENT,
})


class EdgeRel(StrEnum):
    # engineering
    HAS = "HAS"
    CONTAINS = "CONTAINS"
    EXPOSES = "EXPOSES"
    DEPENDS_ON = "DEPENDS_ON"
    READS = "READS"
    WRITES = "WRITES"
    USES_TECH = "USES_TECH"
    DECIDED_BY = "DECIDED_BY"
    AFFECTS = "AFFECTS"
    SATISFIES = "SATISFIES"
    OWNED_BY = "OWNED_BY"
    DEPLOYED_TO = "DEPLOYED_TO"
    DEFINES_TERM = "DEFINES_TERM"
    # evidence
    SPAWNS = "SPAWNS"
    DERIVED_FROM = "DERIVED_FROM"
    YIELDS = "YIELDS"
    PROVES = "PROVES"
    REFUTES = "REFUTES"
    COVERS = "COVERS"
    RESOLVES = "RESOLVES"
    APPROVED_BY = "APPROVED_BY"
    SHIPPED_IN = "SHIPPED_IN"
    CAUSED = "CAUSED"
    RECOVERED_BY = "RECOVERED_BY"


ENGINEERING_RELS: Final[frozenset[EdgeRel]] = frozenset({
    EdgeRel.HAS, EdgeRel.CONTAINS, EdgeRel.EXPOSES, EdgeRel.DEPENDS_ON, EdgeRel.READS, EdgeRel.WRITES,
    EdgeRel.USES_TECH, EdgeRel.DECIDED_BY, EdgeRel.AFFECTS, EdgeRel.SATISFIES, EdgeRel.OWNED_BY,
    EdgeRel.DEPLOYED_TO, EdgeRel.DEFINES_TERM,
})

#: Structural relations that also link EVIDENCE nodes (both ends in the same graph): the backlog hierarchy
#: (project CONTAINS epic CONTAINS feature CONTAINS story), requirement dependencies (story DEPENDS_ON story) and
#: incident AFFECTS release. Anchors remain the only cross-graph link.
DUAL_GRAPH_RELS: Final[frozenset[EdgeRel]] = frozenset({EdgeRel.CONTAINS, EdgeRel.DEPENDS_ON, EdgeRel.AFFECTS})


class EdgeSource(StrEnum):
    """Edge provenance (docs/08 §8 `edges.source`)."""

    CODE_INDEX = "code_index"
    MANIFEST = "manifest"
    ADR = "adr"
    AGENT_OBSERVATION = "agent_observation"
    HUMAN = "human"
    DERIVED = "derived"


#: When the same edge is re-observed from another source the stronger one is kept (an agent never downgrades a fact).
SOURCE_AUTHORITY: Final[dict[EdgeSource, int]] = {
    EdgeSource.HUMAN: 5, EdgeSource.CODE_INDEX: 4, EdgeSource.MANIFEST: 4, EdgeSource.ADR: 3,
    EdgeSource.DERIVED: 2, EdgeSource.AGENT_OBSERVATION: 1,
}


class AnchorRelation(StrEnum):
    """Evidence ↔ engineering anchors (docs/03 §13.3). docs/08 leaves it free text; we close it (see README)."""

    TOUCHES = "touches"
    MODIFIES = "modifies"
    TESTS = "tests"
    DEPLOYS = "deploys"
    AFFECTS = "affects"
    IMPLEMENTS = "implements"
    REFERENCES = "references"
    OBSERVED_ON = "observed_on"


def graph_of(kind: NodeKind) -> KgGraph:
    return KgGraph.ENGINEERING if kind in ENGINEERING_KINDS else KgGraph.EVIDENCE


def graph_of_rel(rel: EdgeRel) -> KgGraph:
    return KgGraph.ENGINEERING if rel in ENGINEERING_RELS else KgGraph.EVIDENCE


def rel_allowed_in(rel: EdgeRel, graph: KgGraph) -> bool:
    """Whether `rel` may link two nodes of `graph` (DUAL_GRAPH_RELS link either graph, never across)."""
    return graph is graph_of_rel(rel) or rel in DUAL_GRAPH_RELS


_K = NodeKind
#: Domain/range constraints per relation; missing side = any kind of the relation's graph.
REL_CONSTRAINTS: Final[dict[EdgeRel, tuple[frozenset[NodeKind] | None, frozenset[NodeKind] | None]]] = {
    EdgeRel.CONTAINS: (frozenset({_K.REPOSITORY, _K.MODULE, _K.COMPONENT, _K.SERVICE, _K.DATASTORE, _K.PROJECT,
                                  _K.WORK_ITEM}),
                       frozenset({_K.MODULE, _K.COMPONENT, _K.SERVICE, _K.TABLE, _K.API_ENDPOINT, _K.WORK_ITEM})),
    EdgeRel.EXPOSES: (frozenset({_K.SERVICE, _K.COMPONENT, _K.MODULE}), frozenset({_K.API_ENDPOINT})),
    EdgeRel.READS: (None, frozenset({_K.DATASTORE, _K.TABLE})),
    EdgeRel.WRITES: (None, frozenset({_K.DATASTORE, _K.TABLE})),
    EdgeRel.USES_TECH: (None, frozenset({_K.TECHNOLOGY})),
    EdgeRel.DECIDED_BY: (None, frozenset({_K.ADR})),
    EdgeRel.AFFECTS: (frozenset({_K.ADR, _K.REQUIREMENT, _K.INCIDENT}), None),
    EdgeRel.SATISFIES: (None, frozenset({_K.REQUIREMENT})),
    EdgeRel.OWNED_BY: (None, frozenset({_K.TEAM})),
    EdgeRel.DEPLOYED_TO: (None, frozenset({_K.ENVIRONMENT})),
    EdgeRel.DEFINES_TERM: (None, frozenset({_K.GLOSSARY_TERM})),
    EdgeRel.APPROVED_BY: (None, frozenset({_K.APPROVAL})),
    EdgeRel.SHIPPED_IN: (None, frozenset({_K.RELEASE})),
    EdgeRel.RECOVERED_BY: (frozenset({_K.FAILURE, _K.INCIDENT}), frozenset({_K.RECOVERY})),
}

#: Relations an agent may never assert: containment is derived from the code index (docs/03 §13.1).
CODE_DERIVED_RELS: Final[frozenset[EdgeRel]] = frozenset({EdgeRel.CONTAINS})

#: Lifecycle state machine per kind (first key = initial state). Kinds absent here are stateless.
KIND_STATES: Final[dict[NodeKind, dict[str, tuple[str, ...]]]] = {
    _K.ADR: {"proposed": ("accepted", "rejected"), "accepted": ("superseded", "deprecated"), "superseded": (),
             "deprecated": (), "rejected": ()},
    _K.REQUIREMENT: {"draft": ("approved", "withdrawn"), "approved": ("satisfied", "withdrawn"),
                     "satisfied": ("approved", "withdrawn"), "withdrawn": ()},
    _K.WORK_ITEM: {"open": ("in_progress", "cancelled"), "in_progress": ("done", "cancelled", "open"), "done": (),
                   "cancelled": ()},
    _K.TASK: {"pending": ("running", "cancelled"), "running": ("completed", "failed", "cancelled"),
              "failed": ("running", "cancelled"), "completed": (), "cancelled": ()},
    _K.AGENT_RUN: {"running": ("succeeded", "failed", "cancelled"), "succeeded": (), "failed": (), "cancelled": ()},
    _K.TOOL_CALL: {"requested": ("ok", "error", "denied"), "ok": (), "error": (), "denied": ()},
    _K.CODE_CHANGE: {"proposed": ("merged", "abandoned"), "merged": ("reverted",), "abandoned": (), "reverted": ()},
    _K.TEST_RUN: {"running": ("passed", "failed", "skipped", "not_run"), "passed": (), "failed": (), "skipped": (),
                  "not_run": ()},
    _K.FINDING: {"open": ("confirmed", "dismissed"), "confirmed": ("fixed", "open"), "fixed": ("open",),
                 "dismissed": ("open",)},
    _K.UNKNOWN: {"open": ("investigating", "blocked", "contradicted", "resolved"),
                 "investigating": ("blocked", "contradicted", "resolved"), "blocked": ("investigating", "resolved"),
                 "contradicted": ("investigating", "resolved"), "resolved": ()},
    _K.HYPOTHESIS: {"open": ("supported", "refuted"), "supported": ("open",), "refuted": ("open",)},
    _K.APPROVAL: {"requested": ("approved", "rejected", "expired"), "approved": (), "rejected": (), "expired": ()},
    _K.RELEASE: {"planned": ("deployed", "cancelled"), "deployed": ("rolled_back",), "rolled_back": (),
                 "cancelled": ()},
    _K.INCIDENT: {"open": ("mitigated", "resolved"), "mitigated": ("resolved", "open"), "resolved": ("open",)},
    _K.RECOVERY: {"planned": ("applied", "abandoned"), "applied": ("succeeded", "failed"), "succeeded": (),
                  "failed": (), "abandoned": ()},
}

#: Default relations followed by impact analysis ("who depends on / contains / exposes X").
DEFAULT_IMPACT_RELS: Final[tuple[EdgeRel, ...]] = (
    EdgeRel.DEPENDS_ON, EdgeRel.CONTAINS, EdgeRel.USES_TECH, EdgeRel.READS, EdgeRel.WRITES, EdgeRel.EXPOSES,
)


def kind_label(kind: NodeKind) -> str:
    """Display label of a kind: `api_endpoint` → `ApiEndpoint` (closed vocabulary)."""
    return "".join(p.capitalize() for p in kind.value.split("_"))
