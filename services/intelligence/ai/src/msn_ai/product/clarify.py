"""Grilling / clarification (Easy-Vibe EV6): ≤4 questions per round, each with options and a recommended answer,
targeting the weakest clarity dimensions first. Rule question bank = deterministic fallback; model questions are
validated and re-targeted by code.
"""
from __future__ import annotations

from collections.abc import Sequence

from msn_ai.core.vocabulary import RiskTier, at_least

from .ambiguity import answered_dimensions
from .models import MAX_QUESTIONS_PER_ROUND, QA, AmbiguityAssessment, ClarifyQuestion, Dimension
from .text import vague_terms

# A dimension is worth asking about when its clarity is below this.
ASK_BELOW = 0.75
ALWAYS_BLOCKING = frozenset({Dimension.GOAL, Dimension.ACCEPTANCE, Dimension.SCOPE})

_BANK: dict[Dimension, tuple[str, list[str], str, str]] = {
    Dimension.GOAL: (
        "What outcome must this change achieve, and for what reason (the 'so that')?",
        ["Outcome stated as a measurable user/business result", "Keep the request as written (I will explain below)"],
        "Outcome stated as a measurable user/business result",
        "A goal without an outcome cannot be verified or prioritised.",
    ),
    Dimension.USERS: (
        "Who uses this (role/actor), and who must NOT be affected?",
        ["End users of the product", "Internal operators/admins", "API clients / other services"],
        "End users of the product",
        "The actor determines permissions, UX and test fixtures.",
    ),
    Dimension.SCOPE: (
        "Which components are in scope, and what is explicitly out of scope?",
        ["A single component (name it)", "Several components (list them)"],
        "A single component (name it)",
        "A narrow scope keeps each task within one ownership boundary (vertical slice).",
    ),
    Dimension.BEHAVIOUR: (
        "Describe the expected behaviour as 'WHEN <trigger> THE SYSTEM SHALL <response>'.",
        ["I will list WHEN/SHALL statements", "Derive behaviours from the acceptance criteria"],
        "I will list WHEN/SHALL statements",
        "Behaviours written as triggers and responses become tests directly.",
    ),
    Dimension.EDGE_CASES: (
        "How must invalid input, failures and limits behave (error codes/messages)?",
        ["Use the project standard error format", "Specific behaviour (describe)"],
        "Use the project standard error format",
        "Error behaviour is the most common source of plausible-but-wrong implementations.",
    ),
    Dimension.ACCEPTANCE: (
        "What observable result proves this is done? List acceptance criteria (Given/When/Then, one per line).",
        ["I will list the acceptance criteria", "Derive them from the description (review before approval)"],
        "I will list the acceptance criteria",
        "Specs without explicit acceptance criteria cannot pass G1 and cannot be verified.",
    ),
    Dimension.CONSTRAINTS: (
        "Are there constraints (performance targets, compatibility, technology, compliance)?",
        ["No special constraints beyond project defaults", "Yes (list them with numbers)"],
        "No special constraints beyond project defaults",
        "Unstated constraints surface late as rework.",
    ),
}


def is_blocking(d: Dimension, clarity: float, tier: RiskTier) -> bool:
    return d in ALWAYS_BLOCKING or (at_least(tier, RiskTier.T2) and clarity < 0.5)


def target_dimensions(assessment: AmbiguityAssessment, answered: Sequence[QA]) -> list[Dimension]:
    done = answered_dimensions(answered)
    return [d for d in assessment.weakest() if d not in done and assessment.clarity(d) < ASK_BELOW]


def rule_question(d: Dimension, request: str, assessment: AmbiguityAssessment, tier: RiskTier) -> ClarifyQuestion:
    text, options, rec, why = _BANK[d]
    if d in (Dimension.GOAL, Dimension.BEHAVIOUR) and (vague := vague_terms(request)):
        text = f"{text} Make these terms measurable: {', '.join(vague)}."
    return ClarifyQuestion(question_id=f"Q-{d.value}", text=text, options=list(options), recommended=rec,
                           dimension=d, blocking=is_blocking(d, assessment.clarity(d), tier), rationale=why)


def rule_questions(request: str, assessment: AmbiguityAssessment, answered: Sequence[QA],
                   tier: RiskTier) -> list[ClarifyQuestion]:
    return [rule_question(d, request, assessment, tier)
            for d in target_dimensions(assessment, answered)[:MAX_QUESTIONS_PER_ROUND]]


def reconcile_questions(model_qs: Sequence[ClarifyQuestion], request: str, assessment: AmbiguityAssessment,
                        answered: Sequence[QA], tier: RiskTier) -> list[ClarifyQuestion]:
    """Code owns the round: only targeted dimensions, one question per dimension, ≤4, weakest first, ids/blocking
    recomputed; dimensions the model skipped are filled from the rule bank."""
    targets = target_dimensions(assessment, answered)[:MAX_QUESTIONS_PER_ROUND]
    by_dim: dict[Dimension, ClarifyQuestion] = {}
    for q in model_qs:
        if q.dimension in targets and q.dimension not in by_dim:
            by_dim[q.dimension] = q
    out: list[ClarifyQuestion] = []
    for d in targets:
        mq = by_dim.get(d)
        if mq is None:
            out.append(rule_question(d, request, assessment, tier))
        else:
            out.append(mq.model_copy(update={"question_id": f"Q-{d.value}",
                                            "blocking": is_blocking(d, assessment.clarity(d), tier)}))
    return out
