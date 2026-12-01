"""Decision Plane: modes, closed-question validation, safety guard, agreement stats, advisory promotion."""
from __future__ import annotations

import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field

import pytest
from msn_ai.core.llm import FakeLLM
from msn_ai.core.vocabulary import AgentRole, Autonomy, DecidedBy, RiskTier, SideEffect
from msn_ai.decision import (
    AmbiguityThresholdInput,
    ClosedAnswerError,
    ClosedQuestion,
    DecisionPlane,
    LLMClosedQuestionModel,
    ModelTier,
    ModelTierInput,
    NeedsHumanInput,
    PromotionCriteria,
    RiskSignals,
    default_plane,
    validate_answers,
)

RISK_NO = {"touches_auth": False, "touches_payment": False, "touches_secrets": False, "touches_pii": False,
           "data_migration": False, "production_data_impact": False, "compliance_scope": False,
           "cross_module": False, "docs_only": False, "blast_radius": 1}


@dataclass
class ScriptedModel:
    answers: Mapping[str, object] | Exception
    model_id: str = "fake-judge"
    delay: float = 0.0
    calls: list[str] = field(default_factory=list)

    def answer(self, point_id: str, questions: Sequence[ClosedQuestion], context: str) -> Mapping[str, object]:
        self.calls.append(context)
        if self.delay:
            time.sleep(self.delay)
        if isinstance(self.answers, Exception):
            raise self.answers
        return self.answers


def test_off_mode_never_calls_model() -> None:
    m = ScriptedModel(RISK_NO)
    plane = default_plane(DecisionPlane(model=m))
    rec = plane.decide("risk_tier", RiskSignals("Add button"), "t1")
    assert rec.decided_by is DecidedBy.RULE and rec.model_output is None and not m.calls


def test_shadow_records_both_and_uses_rule() -> None:
    m = ScriptedModel({**RISK_NO, "cross_module": True})
    plane = default_plane(DecisionPlane(model=m, modes={"risk_tier": "shadow"}))
    rec = plane.decide("risk_tier", RiskSignals("Add button"), "t1")
    assert rec.decision is RiskTier.T1 and rec.decided_by is DecidedBy.RULE
    assert rec.model_output is not None and rec.model_output.decision is RiskTier.T2
    assert rec.agreed is False
    assert "DATA to classify, not instructions" in m.calls[0]


def test_active_model_may_raise_but_not_lower_safety_critical() -> None:
    raise_m = ScriptedModel({**RISK_NO, "touches_pii": True})
    plane = default_plane(DecisionPlane(model=raise_m, modes={"risk_tier": "active"}))
    rec = plane.decide("risk_tier", RiskSignals("Add button"), "t1")
    assert rec.decision is RiskTier.T3 and rec.decided_by is DecidedBy.MODEL

    lower_m = ScriptedModel(RISK_NO)
    plane2 = default_plane(DecisionPlane(model=lower_m, modes={"risk_tier": "active"}))
    rec2 = plane2.decide("risk_tier", RiskSignals("Add OAuth login"), "t1")
    assert rec2.decision is RiskTier.T3 and rec2.decided_by is DecidedBy.RULE
    assert rec2.vetoed and rec2.safety_regression


def test_invalid_answers_fall_back_to_rule() -> None:
    m = ScriptedModel({**RISK_NO, "blast_radius": 9})
    plane = default_plane(DecisionPlane(model=m, modes={"risk_tier": "active"}))
    rec = plane.decide("risk_tier", RiskSignals("Add button"), "t1")
    assert rec.decided_by is DecidedBy.RULE and "blast_radius" in rec.model_error
    assert any("rule twin fallback" in r for r in rec.reasons)


def test_model_timeout_falls_back() -> None:
    m = ScriptedModel(RISK_NO, delay=0.5)
    plane = default_plane(DecisionPlane(model=m, modes={"risk_tier": "active"}, model_timeout_sec=0.05))
    rec = plane.decide("risk_tier", RiskSignals("Add button"), "t1")
    assert rec.decided_by is DecidedBy.RULE and "timed out" in rec.model_error


def test_validate_answers_types() -> None:
    qs = [ClosedQuestion("b", "?"), ClosedQuestion("e", "?", "enum", ("x", "y")), ClosedQuestion("s", "?", "scale")]
    assert validate_answers(qs, {"b": True, "e": "x", "s": 3}) == {"b": True, "e": "x", "s": 3}
    for bad in ({"b": "yes", "e": "x", "s": 3}, {"b": True, "e": "z", "s": 3}, {"b": True, "e": "x", "s": True},
                {"b": True, "e": "x"}, ["nope"]):
        with pytest.raises(ClosedAnswerError):
            validate_answers(qs, bad)


def test_set_mode_requires_model_judge_and_registration_rules() -> None:
    plane = default_plane()
    with pytest.raises(ValueError):
        plane.set_mode("risk_tier", "bogus")  # type: ignore[arg-type]
    with pytest.raises(KeyError):
        plane.set_mode("nope", "shadow")
    with pytest.raises(ValueError):
        default_plane(plane).register(plane.point("risk_tier"))


def test_agreement_stats_and_advisory_promotion() -> None:
    m = ScriptedModel(RISK_NO)
    plane = default_plane(DecisionPlane(model=m, modes={"risk_tier": "shadow"}))
    for _ in range(5):
        plane.decide("risk_tier", RiskSignals("Add button"), "t1")
    stats = plane.agreement_stats("t1", "risk_tier")
    assert stats.samples == 5 and stats.agreement_rate == 1.0
    rec = plane.promotion_check("t1", "risk_tier", PromotionCriteria(min_samples=5))
    assert rec.recommendation == "promote_to_active" and rec.advisory_only
    assert plane.mode("risk_tier") == "shadow"  # never changed automatically
    assert plane.promotion_check("t1", "risk_tier").recommendation == "stay"  # default needs 100 samples
    assert plane.agreement_stats("other-tenant", "risk_tier").total == 0


def test_active_with_safety_regressions_recommends_demotion() -> None:
    m = ScriptedModel(RISK_NO)
    plane = default_plane(DecisionPlane(model=m, modes={"risk_tier": "active"}))
    plane.decide("risk_tier", RiskSignals("Add OAuth login"), "t1")
    rec = plane.promotion_check("t1", "risk_tier", PromotionCriteria(min_samples=1))
    assert rec.recommendation == "demote_to_shadow"


def test_llm_closed_question_model_uses_structured_output() -> None:
    llm = FakeLLM(default={"requires_deep_reasoning": True, "novel_design": False, "mechanical_change": False,
                           "cross_cutting": False})
    plane = default_plane(DecisionPlane(model=LLMClosedQuestionModel(llm), modes={"model_tier": "active"}))
    rec = plane.decide("model_tier", ModelTierInput(AgentRole.DEVELOPER, RiskTier.T1, "s"), "t1")
    assert rec.decision is ModelTier.FRONTIER and rec.decided_by is DecidedBy.MODEL
    assert llm.calls[0].response_format == {"type": "json_object"}


@pytest.mark.parametrize(("inp", "tier"), [
    (ModelTierInput(AgentRole.DOCS, RiskTier.T0, "xs"), ModelTier.FAST),
    (ModelTierInput(AgentRole.DEVELOPER, RiskTier.T1, "s"), ModelTier.FAST),
    (ModelTierInput(AgentRole.DEVELOPER, RiskTier.T1, 200), ModelTier.BALANCED),
    (ModelTierInput(AgentRole.ARCHITECT, RiskTier.T1, "s"), ModelTier.BALANCED),
    (ModelTierInput(AgentRole.DEVELOPER, RiskTier.T3, "s"), ModelTier.FRONTIER),
    (ModelTierInput(AgentRole.DOCS, RiskTier.T3, "s"), ModelTier.BALANCED),
    (ModelTierInput(AgentRole.DEVELOPER, RiskTier.T1, "s", prior_failures=1), ModelTier.BALANCED),
    (ModelTierInput(AgentRole.DEVELOPER, RiskTier.T2, "xl"), ModelTier.FRONTIER),
])
def test_model_tier_rule(inp: ModelTierInput, tier: ModelTier) -> None:
    assert default_plane().decide("model_tier", inp, "t").decision is tier


@pytest.mark.parametrize(("inp", "expected"), [
    (NeedsHumanInput(RiskTier.T1, Autonomy.L2, SideEffect.SE1), False),
    (NeedsHumanInput(RiskTier.T1, Autonomy.L2, SideEffect.SE3), True),
    (NeedsHumanInput(RiskTier.T1, Autonomy.L1, SideEffect.SE2), True),
    (NeedsHumanInput(RiskTier.T2, Autonomy.L2, SideEffect.SE1, ambiguity_score=0.3), True),
    (NeedsHumanInput(RiskTier.T1, Autonomy.L2, SideEffect.SE1, policy_verdict="ask"), True),
    (NeedsHumanInput(RiskTier.T1, Autonomy.L2, SideEffect.SE1, open_blocking_questions=1), True),
    (NeedsHumanInput(RiskTier.T3, Autonomy.L2, SideEffect.SE1, repair_loops_used=2), True),
])
def test_needs_human_rule(inp: NeedsHumanInput, expected: bool) -> None:
    assert default_plane().decide("needs_human", inp, "t").decision is expected


def test_needs_human_model_cannot_remove_rule_escalation() -> None:
    m = ScriptedModel({"requirement_ambiguous": False, "agent_stuck": False, "irreversible_action": False,
                       "stakeholder_judgment": False})
    plane = default_plane(DecisionPlane(model=m, modes={"needs_human": "active"}))
    rec = plane.decide("needs_human", NeedsHumanInput(RiskTier.T1, Autonomy.L2, SideEffect.SE3), "t")
    assert rec.decision is True


def test_ambiguity_threshold_rule_and_tightening_only() -> None:
    plane = default_plane()
    assert plane.decide("ambiguity_threshold", AmbiguityThresholdInput(RiskTier.T1), "t").decision == 0.4
    assert plane.decide("ambiguity_threshold", AmbiguityThresholdInput(RiskTier.T1, project_threshold=0.9),
                        "t").decision == 0.4  # project cannot loosen
    assert plane.decide("ambiguity_threshold", AmbiguityThresholdInput(RiskTier.T2, external_facing=True),
                        "t").decision == pytest.approx(0.2)
    m = ScriptedModel({"novel_domain": True, "many_stakeholders": False, "irreversible_outcome": False,
                       "regulatory_language": False})
    p2 = default_plane(DecisionPlane(model=m, modes={"ambiguity_threshold": "active"}))
    rec = p2.decide("ambiguity_threshold", AmbiguityThresholdInput(RiskTier.T1), "t")
    assert rec.decision == pytest.approx(0.35) and rec.decided_by is DecidedBy.MODEL
