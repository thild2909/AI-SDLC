"""Injected collaborators — other subsystems (KG, code index / Tool Gateway, event log, caches, harness) sit behind
these small Protocols so msn_ai.memory never imports msn_ai.knowledge / agents / verification."""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

from .types import MemoryUnit


@dataclass(frozen=True)
class Neighbor:
    subject: str
    distance: int


class GraphProvider(Protocol):
    """S11 Knowledge Graph neighbours (subjects/components related to the seeds)."""

    def neighbors(self, *, tenant_id: str, project_id: str | None, seeds: list[str], depth: int) -> list[Neighbor]: ...


@dataclass(frozen=True)
class SourceResolution:
    """Which conflicting memory matches the source of truth? verdict: match | none | unavailable."""

    verdict: Literal["match", "none", "unavailable"]
    memory_id: str | None = None
    evidence_id: str | None = None


@dataclass(frozen=True)
class SourceCheck:
    verdict: Literal["consistent", "inconsistent", "unavailable"]
    evidence_id: str | None = None
    detail: str | None = None


class AuthoritativeSourceVerifier(Protocol):
    """Checks memories against the authoritative source (package.json, .nvmrc, ADR registry, IaC …) via the code index
    or Tool Gateway (docs/07 §7.4). Memory never overrides newer source."""

    def resolve(self, *, tenant_id: str, project_id: str | None, subject: str,
                candidates: list[MemoryUnit]) -> SourceResolution: ...

    def check(self, *, tenant_id: str, memory: MemoryUnit) -> SourceCheck: ...


MemoryEventType = Literal["memory.candidate_created", "memory.transitioned", "memory.forgotten",
                          "memory.conflict_detected", "memory.updated", "skill.proposed", "memory.revalidated"]


@dataclass(frozen=True)
class MemoryEvent:
    type: MemoryEventType
    tenant_id: str
    at: str
    memory_id: str | None = None
    payload: dict[str, Any] = field(default_factory=dict)


class MemoryEventSink(Protocol):
    def emit(self, e: MemoryEvent) -> None: ...


class CacheInvalidator(Protocol):
    """Notified on forget / supersede / retire so caches (Redis, cached context packages) drop the memory."""

    def invalidate(self, *, tenant_id: str, memory_ids: list[str], reason: str) -> None: ...


class RunTenancyResolver(Protocol):
    """Which tenants an agent run touched (provided by the harness)."""

    def tenants_touched(self, agent_run_id: str) -> list[str]: ...


class ListEventSink:
    """Collects events in memory (tests / dev)."""

    def __init__(self) -> None:
        self.events: list[MemoryEvent] = []

    def emit(self, e: MemoryEvent) -> None:
        self.events.append(e)
