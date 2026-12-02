"""Helpers for the learning tests: learning-enabled memory profiles, record writing, human validation."""
from __future__ import annotations

from typing import Any

from memfx import Fx, make_fx

from msn_ai.core.vocabulary import AgentRole
from msn_ai.learning.record import LearningRecord
from msn_ai.memory import (
    DEFAULT_EXTRACTOR_IDS,
    DEFAULT_PROFILES,
    DomainSlot,
    EvidenceRefInput,
    LifecycleStatus,
    MemoryActor,
    MemoryForm,
    MemoryStore,
    MemoryUnit,
    ProfileRegistry,
    RequirementProfile,
)
from msn_ai.memory.types import MemoryDomain


def learning_profile(role: str) -> RequirementProfile:
    return RequirementProfile(
        name=f"{role}.learning", version=1, role=AgentRole(role), forms=(MemoryForm.SEMANTIC, MemoryForm.EPISODIC),
        domains=(DomainSlot(domain=MemoryDomain.LEARNING, k=5), DomainSlot(domain=MemoryDomain.FAILURE, k=2)),
        token_budget_share=0.25, abstain_below_score=0.0, relevance_floor=0.0)


def learning_registry(*roles: str) -> ProfileRegistry:
    return ProfileRegistry([*DEFAULT_PROFILES, *(learning_profile(r) for r in roles or ("backend", "product"))])


def make_learning_fx(store: MemoryStore, **opts: Any) -> Fx:
    opts.setdefault("profiles", learning_registry())
    opts.setdefault("rule_extractors", list(DEFAULT_EXTRACTOR_IDS))
    return make_fx(store, **opts)


def write_record(f: Fx, actor: MemoryActor, rec: LearningRecord, *, evidence: str = "ev_run_1",
                 key: str | None = None) -> MemoryUnit:
    u = f.m.write(rec.to_write_input(actor, idempotency_key=key, evidence_refs=[
        EvidenceRefInput(evidence_id=evidence, source_kind="our_run")]))
    f.clock.advance(minutes=1)
    return u


def validate_and_approve(f: Fx, memory_id: str, *, approve: bool = True) -> MemoryUnit:
    f.m.transition(f.human(), memory_id, LifecycleStatus.VALIDATED,
                   [EvidenceRefInput(evidence_id=f"review:{memory_id}", source_kind="human_review")], "reviewed")
    f.clock.advance(minutes=1)
    if approve:
        f.m.transition(f.human(), memory_id, LifecycleStatus.APPROVED, reason="approved")
        f.clock.advance(minutes=1)
    return f.m.get(f.human(), memory_id)


def auth_lesson(**over: Any) -> LearningRecord:
    data: dict[str, Any] = {
        "learning_id": "LEARN-001", "learning_kind": "failure", "failure_type": "CODE_LOGIC",
        "title": "Backend API endpoint shipped without an authorization check",
        "root_cause": "The orders endpoint read the record by id without checking the caller's tenant and role",
        "lesson": "Every backend API endpoint that reads or writes tenant data needs an authorization check "
                  "covering tenant ownership and role",
        "prevention": "A negative authorization test (other tenant, missing role) exists for each endpoint",
        "recommended_action": "Authorization middleware plus an ownership check in the handler",
        "applicable_roles": ["backend"], "applicable_paths": ["src/api/**"], "confidence": 0.7,
        "sdlc_domain": "security",
    }
    data.update(over)
    return LearningRecord.model_validate(data)
