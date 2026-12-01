"""Knowledge (S11): PostgreSQL Knowledge Graph (engineering + execution evidence graph + anchors), code intelligence on
tree-sitter, and hybrid RAG (LlamaIndex vector + BM25). Every operation is tenant-scoped."""
from .graph import (
    DependentHit,
    EdgeObservation,
    GlossaryEntry,
    GraphFact,
    GraphProvider,
    ImpactHit,
    KnowledgeGraph,
    NodeObservation,
    TraceabilityReport,
    UpgradeImpact,
    UpsertResult,
)
from .identity import IdentityError, compute_identity_key, dependency_prefix
from .memory_store import InMemoryKgStore
from .model import KgAnchor, KgEdge, KgError, KgNode, KgStore
from .service import IndexSummary, KnowledgeService, SymbolCheck
from .vocabulary import AnchorRelation, EdgeRel, EdgeSource, KgGraph, NodeKind

__all__ = [
    "AnchorRelation", "DependentHit", "EdgeObservation", "EdgeRel", "EdgeSource", "GlossaryEntry", "GraphFact",
    "GraphProvider", "IdentityError", "ImpactHit", "InMemoryKgStore", "IndexSummary", "KgAnchor", "KgEdge", "KgError",
    "KgGraph", "KgNode", "KgStore", "KnowledgeGraph", "KnowledgeService", "NodeKind", "NodeObservation", "SymbolCheck",
    "TraceabilityReport", "UpgradeImpact", "UpsertResult", "compute_identity_key", "dependency_prefix",
]
