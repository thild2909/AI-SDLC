"""Facade used by the harness loop controller (docs/06 §5.2): attribute → persist → decide the next step.

Guarantees "no retry without attribution": the only way to obtain a `recover` decision is through `handle_failure`,
which persists the attribution first.
"""
from __future__ import annotations

from dataclasses import dataclass

from ..core.vocabulary import RiskTier
from .engine import FailureAttributionEngine
from .repair_loop import RepairDecision, decide_repair
from .store import AttributionStore
from .types import AttributionRecord, FailureInput, Outcome


@dataclass(frozen=True)
class HandledFailure:
    attribution: AttributionRecord
    decision: RepairDecision


class FailureAttributionService:
    def __init__(self, engine: FailureAttributionEngine, store: AttributionStore) -> None:
        self.engine = engine
        self.store = store

    def handle_failure(self, i: FailureInput, tier: RiskTier, max_loops: int | None = None) -> HandledFailure:
        history = self.store.list_by_task(i.tenant_id, i.task_id)
        att = self.engine.attribute(i)
        self.store.save(att)
        decision = decide_repair(att, history, tier, max_loops)
        if decision.action == "escalate":
            self.store.set_outcome(i.tenant_id, att.attribution_id, "escalated")
        prev = history[-1] if history else None
        if prev is not None and prev.outcome is None:  # the previous recovery did not fix the task
            self.store.set_outcome(i.tenant_id, prev.attribution_id, "failed")
        return HandledFailure(att, decision)

    def mark_recovered(self, tenant_id: str, attribution_id: str) -> None:
        self.store.set_outcome(tenant_id, attribution_id, "recovered")

    def set_outcome(self, tenant_id: str, attribution_id: str, outcome: Outcome) -> None:
        self.store.set_outcome(tenant_id, attribution_id, outcome)
