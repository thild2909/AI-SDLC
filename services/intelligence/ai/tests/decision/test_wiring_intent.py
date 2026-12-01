"""Decision Plane process wiring (modes from settings, tenant-bound model) and the `intent` judgment point."""
from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field

import pytest

from msn_ai.core.llm import FakeLLM
from msn_ai.core.vocabulary import DecidedBy
from msn_ai.decision import (
    INTENT_POINT,
    ClosedQuestion,
    InMemoryJudgmentStore,
    IntentInput,
    LLMClosedQuestionModel,
    build_decision_plane,
    intent_rule,
    kind_for,
    parse_modes,
)


@dataclass
class Scripted:
    answers: Mapping[str, object]
    model_id: str = "fake"
    tenants: list[str] = field(default_factory=list)
    tenant_id: str = ""

    def for_tenant(self, tenant_id: str) -> Scripted:
        self.tenants.append(tenant_id)
        return self

    def answer(self, point_id: str, questions: Sequence[ClosedQuestion], context: str) -> Mapping[str, object]:
        return {q.id: self.answers.get(q.id, False if q.type == "boolean" else
                                       (q.options[0] if q.type == "enum" else q.min)) for q in questions}


def test_parse_modes() -> None:
    assert parse_modes("risk_tier=shadow, needs_human=active;model_tier=off") == {
        "risk_tier": "shadow", "needs_human": "active", "model_tier": "off"}
    assert parse_modes("") == {}
    with pytest.raises(ValueError):
        parse_modes("risk_tier=on")
    with pytest.raises(ValueError):
        parse_modes("risk_tier")


def test_default_modes_shadow_with_model_off_without() -> None:
    with_model = build_decision_plane(store=InMemoryJudgmentStore(), model=Scripted({}))
    assert {with_model.mode(p) for p in with_model.points()} == {"shadow"}
    assert "intent" in with_model.points() and "model_tier" in with_model.points()
    no_model = build_decision_plane(store=None, model=None, modes="risk_tier=shadow")
    assert {no_model.mode(p) for p in no_model.points()} == {"off"}  # forced off without a model


def test_explicit_modes_and_unknown_points() -> None:
    plane = build_decision_plane(store=InMemoryJudgmentStore(), model=Scripted({}),
                                 modes="risk_tier=active,intent=off,bogus=shadow")
    assert plane.mode("risk_tier") == "active" and plane.mode("intent") == "off"
    assert plane.mode("needs_human") == "shadow"


def test_shared_model_is_bound_to_the_judgment_tenant() -> None:
    m = Scripted({"intent": "create_work"})
    plane = build_decision_plane(store=InMemoryJudgmentStore(), model=m)
    plane.decide("intent", IntentInput("Add CSV export"), "tenant-a")
    plane.decide("intent", IntentInput("Add CSV export"), "tenant-b")
    assert m.tenants == ["tenant-a", "tenant-b"]
    llm = LLMClosedQuestionModel(FakeLLM(), tenant_id="svc")
    assert llm.for_tenant("t1").tenant_id == "t1" and llm.for_tenant("svc") is llm


@pytest.mark.parametrize(("text", "intent", "kind"), [
    ("Add SSO login for enterprise customers", "create_work", "feature"),
    ("Could you add dark mode to the settings page?", "create_work", "feature"),
    ("Fix the crash when uploading avatars", "change_work", "bug"),
    ("The export button is broken", "change_work", "bug"),
    ("Refactor the auth middleware", "change_work", "refactor"),
    ("Upgrade React to 19", "change_work", "chore"),
    ("Production is down: checkout outage", "change_work", "incident"),
    ("What is the status of WI-12?", "status_query", None),
    ("How does the billing module compute tax?", "knowledge_question", None),
    ("approve the plan", "approval", None),
    ("LGTM, ship it", "approval", None),
    ("stop the agent and use pnpm instead", "steer_agent", None),
    ("hello there", "other", None),
    ("", "other", None),
])
def test_intent_rule_twin(text: str, intent: str, kind: str | None) -> None:
    o = intent_rule(IntentInput(text))
    assert o.decision == intent and o.reasons
    assert kind_for(o.decision, text) == kind


def test_intent_shadow_records_model_and_uses_rule() -> None:
    plane = build_decision_plane(store=InMemoryJudgmentStore(),
                                 model=Scripted({"intent": "create_work", "mentions_existing_item": True}))
    rec = plane.decide("intent", IntentInput("Fix the login bug"), "t1", subject_kind="work_item_intake")
    assert rec.decision == "change_work" and rec.decided_by is DecidedBy.RULE
    assert rec.model_output is not None and rec.model_output.decision == "change_work"  # existing item ⇒ change
    assert rec.agreed is True
    assert plane.agreement_stats("t1", "intent").samples == 1
    assert not INTENT_POINT.safety_critical
