"""Knowledge Infrastructure (docs/modules/knowledge.md): 5 knowledge bases × 12 SDLC domains on PostgreSQL (migration
0050) — knowledge items + immutable versions, relations (recursive CTE), document ingestion (chunks + pgvector + FTS),
role × domain least-privilege access and the context-engine knowledge provider.

The vocabulary (`domains`) is imported eagerly; the stores / ingestion / retrieval / HTTP modules are exported lazily
(PEP 562) so importing `msn_ai.knowledge.kb.domains` or `.policy_models` stays cheap and cycle-free.
"""
from __future__ import annotations

from importlib import import_module
from typing import Any

from .domains import (
    DEFAULT_ROLE_ACCESS,
    ITEM_DOMAIN,
    ItemType,
    KnowledgeBase,
    SdlcDomain,
    default_readable,
    default_writable,
    domain_for_kind,
    domain_for_memory,
    kb_for_memory,
)

_LAZY: dict[str, str] = {
    # content
    "CONTENT_MODELS": "content", "ContentError": "content", "content_dict": "content", "render_body": "content",
    "validate_content": "content",
    # items
    "InMemoryItemStore": "items", "ItemFilter": "items", "ItemVersion": "items", "KnowledgeError": "items",
    "KnowledgeItem": "items", "KnowledgeItemStore": "items", "NewItem": "items", "NewVersion": "items",
    "PgItemStore": "items", "RELATION_TYPES": "items", "Relation": "items", "RelationHit": "items",
    "canonical_hash": "items", "is_human_principal": "items", "item_ref": "items",
    # access
    "InMemoryRoleDomainAccess": "access", "PgRoleDomainAccess": "access", "RoleAccess": "access",
    "RoleDomainAccess": "access", "default_access": "access",
    # ingestion
    "DocumentIngestor": "ingest", "InMemorySourceStore": "ingest", "IngestRequest": "ingest",
    "IngestResult": "ingest", "KnowledgeSource": "ingest", "PgSourceStore": "ingest", "SourceStore": "ingest",
    "chunk_sections": "ingest", "default_embedder": "ingest", "extract": "ingest",
    # retrieval
    "InMemoryKnowledgeBackend": "retrieval", "KnowledgeRetriever": "retrieval", "PgKnowledgeBackend": "retrieval",
    # code index persistence
    "CodeChunkStore": "code_store", "InMemoryCodeChunkStore": "code_store", "PgCodeChunkStore": "code_store",
    # KG role filtering
    "RoleFilteredGraphProvider": "kg_filter", "filter_facts": "kg_filter", "filter_nodes": "kg_filter",
    "node_domain": "kg_filter", "pg_node_domains": "kg_filter",
    # HTTP
    "KnowledgeComponents": "http", "mount_knowledge": "http", "resolve_components": "http",
}


def __getattr__(name: str) -> Any:
    mod = _LAZY.get(name)
    if mod is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    value = getattr(import_module(f".{mod}", __name__), name)
    globals()[name] = value
    return value


__all__ = [
    "CONTENT_MODELS",
    "DEFAULT_ROLE_ACCESS",
    "ITEM_DOMAIN",
    "RELATION_TYPES",
    "CodeChunkStore",
    "ContentError",
    "DocumentIngestor",
    "InMemoryCodeChunkStore",
    "InMemoryItemStore",
    "InMemoryKnowledgeBackend",
    "InMemoryRoleDomainAccess",
    "InMemorySourceStore",
    "IngestRequest",
    "IngestResult",
    "ItemFilter",
    "ItemType",
    "ItemVersion",
    "KnowledgeBase",
    "KnowledgeComponents",
    "KnowledgeError",
    "KnowledgeItem",
    "KnowledgeItemStore",
    "KnowledgeRetriever",
    "KnowledgeSource",
    "NewItem",
    "NewVersion",
    "PgCodeChunkStore",
    "PgItemStore",
    "PgKnowledgeBackend",
    "PgRoleDomainAccess",
    "PgSourceStore",
    "Relation",
    "RelationHit",
    "RoleAccess",
    "RoleDomainAccess",
    "RoleFilteredGraphProvider",
    "SdlcDomain",
    "SourceStore",
    "canonical_hash",
    "chunk_sections",
    "content_dict",
    "default_access",
    "default_embedder",
    "default_readable",
    "default_writable",
    "domain_for_kind",
    "domain_for_memory",
    "extract",
    "filter_facts",
    "filter_nodes",
    "is_human_principal",
    "item_ref",
    "kb_for_memory",
    "mount_knowledge",
    "node_domain",
    "pg_node_domains",
    "render_body",
    "resolve_components",
    "validate_content",
]
