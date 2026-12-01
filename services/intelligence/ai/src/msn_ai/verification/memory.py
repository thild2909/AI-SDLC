"""Reference in-process FailureMemory (exact signature hash + token-set similarity), tenant-scoped.

Production lookups go through the Memory Engine (docs/07: exact + BM25 + vector) by implementing the `FailureMemory`
protocol; this adapter keeps the port testable and usable in dev.
"""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from .signature import sha256, signature_similarity
from .types import FailureClass, FailureMemoryHit, RecoveryPlan


@dataclass(frozen=True)
class FailureMemoryEntry:
    memory_id: str
    tenant_id: str
    signature: str
    cls: FailureClass | None = None
    root_cause: str | None = None
    validated_fix: RecoveryPlan | None = None


class InMemoryFailureMemory:
    def __init__(self, min_similarity: float = 0.5) -> None:
        self._entries: list[FailureMemoryEntry] = []
        self._min = min_similarity

    def add(self, e: FailureMemoryEntry) -> None:
        self._entries.append(e)

    def lookup(self, tenant_id: str, signature: str, signature_hash: str, limit: int) -> Sequence[FailureMemoryHit]:
        scored = [(e, 1.0 if sha256(e.signature) == signature_hash else signature_similarity(e.signature, signature))
                  for e in self._entries if e.tenant_id == tenant_id]
        scored = sorted((x for x in scored if x[1] >= self._min), key=lambda x: (-x[1], x[0].memory_id))[:limit]
        return [FailureMemoryHit(e.memory_id, round(s, 3), e.cls, e.root_cause, e.validated_fix) for e, s in scored]
