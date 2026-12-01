"""Ambiguity scoring (code computes the weighted score) and grilling (≤4 questions with recommendations)."""
from __future__ import annotations

import json

import pytest
from dspy.utils import DummyLM
from msn_ai.core.vocabulary import RiskTier
from msn_ai.product import QA, Dimension, ProductIntelligence
from msn_ai.product.ambiguity import blend, rule_assessment, weighted_score
from msn_ai.product.models import DIMENSION_WEIGHTS, DimensionScore

from .conftest import CLEAR_REQUEST, VAGUE_REQUEST


def test_weights_sum_to_one_and_score_formula() -> None:
    assert sum(DIMENSION_WEIGHTS.values()) == pytest.approx(1.0)
    dims = [DimensionScore(dimension=d, clarity=1.0 if d is Dimension.GOAL else 0.0) for d in Dimension]
    assert weighted_score(dims) == pytest.approx(0.8)


def test_vague_request_scores_high_detailed_low() -> None:
    vague = rule_assessment(VAGUE_REQUEST)
    clear = rule_assessment(CLEAR_REQUEST)
    assert vague.score > 0.7 and clear.score < 0.15
    assert vague.weakest()[0] is Dimension.ACCEPTANCE  # highest weighted unclarity first


def test_answers_reduce_ambiguity() -> None:
    before = rule_assessment(VAGUE_REQUEST)
    after = rule_assessment(VAGUE_REQUEST, [QA(question_id="Q-acceptance", answer="- Given x when y then z happens"),
                                            QA(question_id="Q-users", answer="End users of the product")])
    assert after.score < before.score
    assert after.clarity(Dimension.ACCEPTANCE) >= 0.9 and after.clarity(Dimension.USERS) >= 0.9


def test_blend_requires_all_dimensions_and_code_computes_score() -> None:
    rule = rule_assessment(VAGUE_REQUEST)
    model = [DimensionScore(dimension=d, clarity=1.0) for d in Dimension]
    b = blend(rule, model)
    assert b.source == "blend"
    assert b.score == pytest.approx(round(rule.score / 2, 4), abs=0.01)
    with pytest.raises(ValueError):
        blend(rule, model[:3])


def test_clarify_vague_asks_at_most_four_with_recommendations() -> None:
    res = ProductIntelligence().clarify("t1", VAGUE_REQUEST, tier=RiskTier.T2)
    assert not res.ready_for_spec and res.threshold == 0.25
    assert 1 <= len(res.questions) <= 4
    for q in res.questions:
        assert q.recommended in q.options and len(q.options) >= 2
        assert q.question_id == f"Q-{q.dimension.value}"
    assert res.questions[0].dimension is res.ambiguity.weakest()[0]
    assert "better" in next(q.text for q in res.questions if q.dimension is Dimension.GOAL)  # vague term surfaced


def test_clarify_does_not_reask_answered_dimensions() -> None:
    first = ProductIntelligence().clarify("t1", VAGUE_REQUEST, tier=RiskTier.T1)
    answered = [QA(question_id=q.question_id, question=q.text, answer=q.recommended) for q in first.questions]
    second = ProductIntelligence().clarify("t1", VAGUE_REQUEST, answered, tier=RiskTier.T1)
    asked_before = {q.dimension for q in first.questions}
    assert not asked_before & {q.dimension for q in second.questions}
    assert second.ambiguity.score < first.ambiguity.score


def test_clear_request_is_ready_without_questions() -> None:
    res = ProductIntelligence().clarify("t1", CLEAR_REQUEST, tier=RiskTier.T3)
    assert res.ready_for_spec and res.questions == []


def test_clarify_tier_defaults_from_risk_assessment() -> None:
    res = ProductIntelligence().clarify("t1", VAGUE_REQUEST)  # "login" ⇒ T3 ⇒ threshold 0.15
    assert res.threshold == 0.15


def test_dspy_clarify_is_validated_and_retargeted_by_code() -> None:
    dims = [{"dimension": d.value, "clarity": 0.1, "rationale": "unclear"} for d in Dimension]
    questions = [
        {"dimension": "acceptance", "text": "Which checks prove login works?", "options": ["List them", "Derive"],
         "recommended": "List them", "rationale": "verifiable"},
        {"dimension": "goal", "text": "What outcome do you want?", "options": ["A", "B"],
         "recommended": "C"},  # invalid: recommendation not an option ⇒ dropped, refilled from rule bank
        {"dimension": "constraints", "text": "Not a target dimension this round?", "options": ["x", "y"],
         "recommended": "x"},
    ]
    lm = DummyLM([{"dimensions": json.dumps(dims)}, {"questions": json.dumps(questions)}])
    pi = ProductIntelligence(lm=lm)
    res = pi.clarify("t1", VAGUE_REQUEST, tier=RiskTier.T2)
    assert res.ambiguity.source == "blend" and len(res.questions) == 4
    acc = next(q for q in res.questions if q.dimension is Dimension.ACCEPTANCE)
    assert acc.text == "Which checks prove login works?" and acc.blocking
    goal = next(q for q in res.questions if q.dimension is Dimension.GOAL)
    assert goal.recommended in goal.options and goal.text != "What outcome do you want?"
    assert any("dropped question" in f for f in pi.fallbacks)


def test_dspy_failure_falls_back_to_rules() -> None:
    lm = DummyLM([{"dimensions": "not json"}] * 5)
    pi = ProductIntelligence(lm=lm)
    res = pi.clarify("t1", VAGUE_REQUEST, tier=RiskTier.T1)
    assert res.ambiguity.source == "rule" and res.questions and pi.fallbacks


def test_fallback_history_is_bounded_and_keeps_no_request_text() -> None:
    from msn_ai.product.engine import FALLBACK_HISTORY

    pi = ProductIntelligence(lm=DummyLM([{"dimensions": "not json"}] * 500))
    secret_request = "Make login better for ACME-INTERNAL-CODENAME"
    for _ in range(FALLBACK_HISTORY + 20):
        pi._program("AssessAmbiguity", lambda: (_ for _ in ()).throw(ValueError(secret_request)))
    assert len(pi.fallbacks) == FALLBACK_HISTORY
    assert all("ACME-INTERNAL-CODENAME" not in f for f in pi.fallbacks)
    assert pi.fallbacks[-1] == "AssessAmbiguity: ValueError"
