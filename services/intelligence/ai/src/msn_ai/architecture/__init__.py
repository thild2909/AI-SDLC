"""Architecture & Diagrams (Architect Agent): deterministic repo extractors (ERD / API / containers), component→code
links, LLM-backed drafting of C4 / sequence diagrams and ADRs, Mermaid rendering, gRPC `msn.ai.v1.ArchitectureService`.
Persistence, versions, diffs and approvals live in the platform (services/control-plane/platform/src/architecture)."""
from __future__ import annotations

from typing import Any


def register(server: Any, deps: Any) -> Any:
    from .grpc_service import register as _register

    return _register(server, deps)


__all__ = ["register"]
