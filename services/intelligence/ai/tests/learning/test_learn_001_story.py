"""LEARN-001 end to end (unit level, InMemory store, FakeLLM):

backend agent ships an API endpoint without an authorization check → task fails → failure memory (rule extractor) +
failure attribution → LLM lesson proposer → shadow candidate → evidence + human validation / approval → the backend
role gets the lesson through the context engine's memory adapter, the product role does not (applicable_roles).
"""
from __future__ import annotations

import json

import pytest
from lfx import make_learning_fx

from msn_ai.context.memory_adapter import ManagerMemoryRetriever
from msn_ai.core.llm import FakeLLM
from msn_ai.learning.proposer import FailureContext, LessonProposer
from msn_ai.learning.record import from_memory
from msn_ai.memory import EvidenceRefInput, InMemoryMemoryStore, LifecycleStatus, MemoryError, TaskEpisode
from msn_ai.memory.extractors import capture_task_end
from msn_ai.verification.store import InMemoryAttributionStore
from msn_ai.verification.types import AttributionRecord, FailureClass, RecoveryKind, RecoveryPlan

QUERY = "implement the orders API endpoint GET /orders/{id} with tenant authorization check"


def test_learn_001_story() -> None:
    f = make_learning_fx(InMemoryMemoryStore())
    harness = f.system(principal="system:harness")

    # 1 the backend task fails: the verifier's negative test shows another tenant's order is readable
    ep = TaskEpisode.model_validate({
        "task_id": "T-42", "outcome": "failure", "evidence_ids": ["ev_run_42"], "role": "backend",
        "task_type": "feature", "touched_paths": ["src/api/orders.ts"],
        "error": "authz test failed: GET /orders/{id} returned 200 for another tenant (expected 403)",
        "root_cause": "endpoint has no authorization check"})
    cap = capture_task_end(f.m, harness, ep)
    failure = next(u for u in (f.m.get(f.human(), i) for i in cap.candidate_ids) if u.domain == "failure")
    assert failure.lifecycle_status == "observed" and failure.trust_level == "system"

    # 2 failure attribution (exec.failure_attributions)
    attributions = InMemoryAttributionStore()
    rec = AttributionRecord(
        attribution_id="fa_42", tenant_id=f.tenant, task_id="T-42", attempt=1, cls=FailureClass.CODE_LOGIC,
        confidence=0.92, decided_by="rule", root_cause="orders endpoint reads by id without tenant/role authorization",
        root_cause_key="authz.missing", signature="expected 403 got 200", signals=["test:authz_other_tenant"],
        evidence_ids=["ev_run_42"], similar_memory_ids=[failure.memory_id],
        recovery_plan=RecoveryPlan(kind=RecoveryKind.REPAIR_CODE, instructions="add the authorization check"),
        created_at="2026-03-01T00:00:00.000Z")
    attributions.save(rec)

    # 3 the LLM proposer drafts the lesson (FakeLLM) → shadow candidate, never injected yet
    llm = FakeLLM(default=json.dumps({
        "learning_kind": "failure", "title": "Backend API endpoint without authorization check",
        "root_cause": "The orders endpoint read the record by id without checking tenant ownership and role",
        "lesson": "Backend API endpoints that return tenant data check tenant ownership and the caller role before "
                  "reading the record; the orders endpoint leaked another tenant's order",
        "prevention": "A negative authorization test (other tenant, missing role) exists for every endpoint",
        "recommended_action": "Authorization middleware plus an ownership check in the handler",
        "applicable_roles": ["backend"], "applicable_paths": ["src/api/**"], "confidence": 0.8}))
    ctx = FailureContext.from_attribution(attributions.get(f.tenant, "fa_42"), role="backend")  # type: ignore[arg-type]
    memories = [f.m.get(f.human(), i) for i in ctx.related_memory_ids]
    res = LessonProposer(llm).propose(f.m, f.system(), ctx, memories, learning_id="LEARN-001")
    lesson = res.memory
    assert res.used_llm and lesson.subject == "learning:LEARN-001"
    assert (lesson.lifecycle_status, lesson.injection_mode, "llm_proposed" in lesson.flags) == (
        "candidate", "shadow", True)
    record = from_memory(lesson)
    assert record is not None and record.applicable_roles == ["backend"] and record.failure_type == "CODE_LOGIC"

    def backend_items() -> set[str]:
        r = ManagerMemoryRetriever(f.m).retrieve(actor=f.actor("backend"), task_contract_ref="T-50",
                                                 profile_id="backend.learning", query=QUERY, token_budget=20_000,
                                                 as_of=None)
        return {i.memory_id for i in r.items}

    assert lesson.memory_id not in backend_items()  # candidate/shadow: logged, never injected

    # 4 no agent can validate it; a human reviews with evidence, validates, approves
    with pytest.raises(MemoryError) as e:
        f.m.transition(f.actor("backend"), lesson.memory_id, LifecycleStatus.VALIDATED, ["ev_run_42"], "self-review")
    assert e.value.reason == "APPROVAL_REQUIRES_HUMAN"
    f.m.add_evidence(f.human(), lesson.memory_id, [EvidenceRefInput(evidence_id="pr:fix-authz#7", source_kind="repo")])
    f.m.transition(f.human(), lesson.memory_id, LifecycleStatus.VALIDATED,
                   [EvidenceRefInput(evidence_id="review:LEARN-001", source_kind="human_review")], "reviewed fix + test")
    approved = f.m.transition(f.human(), lesson.memory_id, LifecycleStatus.APPROVED, reason="security lead approval")
    assert (approved.lifecycle_status, approved.injection_mode, approved.trust_level) == ("approved", "inject",
                                                                                          "approved")

    # 5 the next backend task gets the lesson in its context; the product role does not
    assert lesson.memory_id in backend_items()
    product = ManagerMemoryRetriever(f.m).retrieve(actor=f.actor("product"), task_contract_ref="T-51",
                                                   profile_id="product.learning", query=QUERY, token_budget=20_000,
                                                   as_of=None)
    assert lesson.memory_id not in {i.memory_id for i in product.items}
    trail = f.m.explain(f.human(), lesson.memory_id)
    assert trail.approved_by == "human:owner" and any(u.role == "backend" and u.mode == "inject" for u in trail.usage)
