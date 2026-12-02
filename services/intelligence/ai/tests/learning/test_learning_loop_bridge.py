"""Approved learning → Loop C candidates through the public LoopC API (invariants unchanged)."""
from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

import pytest
from lfx import auth_lesson, make_learning_fx, validate_and_approve, write_record

from msn_ai.core.vocabulary import AgentRole
from msn_ai.evaluation.loop_c import CandidateKind, CandidateState, InMemoryLoopCStore, LoopC, LoopCRefused
from msn_ai.evaluation.models import GoldSet, SeStep
from msn_ai.learning.loop_bridge import propose_improvements
from msn_ai.memory import DEFAULT_REGISTRY, InMemoryMemoryStore, ProfileRegistry, RequirementProfile


class _NoEval:
    def evaluate(self, candidate: Any) -> Any:
        raise LoopCRefused("not used")


def _loop_c() -> LoopC:
    return LoopC(InMemoryLoopCStore(), _NoEval(), owners={"*": {"owner@acme"}},
                 clock=lambda: datetime(2026, 3, 1, tzinfo=UTC))


def test_only_approved_structured_learning_feeds_loop_c() -> None:
    f = make_learning_fx(InMemoryMemoryStore())
    lc = _loop_c()
    cand = write_record(f, f.actor("backend"), auth_lesson())
    with pytest.raises(LoopCRefused):
        propose_improvements(cand, lc, proposed_by="user:lead")
    validated = validate_and_approve(f, cand.memory_id, approve=False)
    with pytest.raises(LoopCRefused):
        propose_improvements(validated, lc, proposed_by="user:lead")
    assert lc.store.list_candidates(f.tenant) == []


def test_skill_and_memory_profile_candidates_with_eval_case() -> None:
    f = make_learning_fx(InMemoryMemoryStore())
    approved = validate_and_approve(f, write_record(f, f.actor("backend"), auth_lesson(
        applicable_roles=["backend", "developer"])).memory_id)
    lc = _loop_c()
    # fixed registry (independent of data/memory-profiles): backend lacks a learning slot, developer has one
    base = DEFAULT_REGISTRY.for_role(AgentRole.BACKEND).model_dump(mode="json")
    registry = ProfileRegistry([
        RequirementProfile.model_validate({**base, "name": "backend.default", "version": 1, "domains": [
            d for d in base["domains"] if d["domain"] != "learning"]}),
        RequirementProfile.model_validate({**base, "name": "developer.default", "version": 1, "role": "developer",
                                           "domains": [*base["domains"], {"domain": "learning", "k": 2}]
                                           if not any(d["domain"] == "learning" for d in base["domains"])
                                           else base["domains"]})])
    res = propose_improvements(approved, lc, proposed_by="user:lead", profiles=registry,
                               role_skills={AgentRole.BACKEND: ["api-security"], AgentRole.DEVELOPER: ["api-security"]})
    skills = [c for c in res.candidates if c.kind == CandidateKind.SKILL]
    profiles = [c for c in res.candidates if c.kind == CandidateKind.MEMORY_PROFILE]
    assert [(c.target, c.payload["roles"]) for c in skills] == [("skill:api-security", ["backend", "developer"])]
    sk = skills[0]
    assert sk.payload["append_markdown"].startswith("## Lessons\n\n### LEARN-001")
    assert "Prevention: A negative authorization test" in sk.payload["append_markdown"]
    assert sk.touched_paths == ["agents/skills/api-security.md"] and sk.source_tenants == [f.tenant]
    assert all(c.state == CandidateState.PROPOSED and c.proposed_by == "user:lead" for c in res.candidates)
    # backend.default@1 does not retrieve `learning` → new profile version proposed; developer.default already does
    assert not any(d.domain == "learning" for d in registry.get("backend.default").domains)
    assert [c.target for c in profiles] == ["memory_profile:backend.default"]
    prof = profiles[0].payload["profile"]
    RequirementProfile.model_validate(prof)  # the proposed profile is valid data
    assert prof["version"] == 2 and {"domain": "learning", "k": 3} in prof["domains"]
    assert profiles[0].touched_paths == ["data/memory-profiles/backend.default@2.json"]
    assert any("developer.default" in s and "already retrieves" in s for s in res.skipped)
    case = res.evaluation_case
    assert case.heldout_admission == "requires_curator" and case.gold_set == GoldSet.model_validate(
        case.gold_set.model_dump())
    assert case.gold_set.must_retrieve == ("LEARN-001",) and case.setup.seed_memories[0].lifecycle_status == "approved"
    assert all(isinstance(s, SeStep) for s in case.steps) and case.benchmark_task_stub["category"] == "bugfix"
    assert all(c.payload["evaluation_case"]["learning_memory_id"] == approved.memory_id for c in res.candidates)
    # Loop C still gates adoption: a proposed candidate cannot be approved/adopted directly
    with pytest.raises(LoopCRefused):
        lc.approve(f.tenant, sk.candidate_id, "owner@acme", True)
    with pytest.raises(LoopCRefused):
        lc.adopt(f.tenant, sk.candidate_id, "owner@acme")


def test_learning_without_roles_proposes_nothing() -> None:
    f = make_learning_fx(InMemoryMemoryStore())
    approved = validate_and_approve(f, write_record(f, f.actor("backend"), auth_lesson(applicable_roles=[])).memory_id)
    res = propose_improvements(approved, _loop_c(), proposed_by="user:lead")
    assert res.candidates == [] and res.skipped and res.evaluation_case.learning_id == "LEARN-001"
