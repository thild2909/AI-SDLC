"""Ambiguity scoring (OMC deep-interview, docs/03 §4.1 ambiguity gate).

Per-dimension clarity in [0,1] → CODE computes the weighted ambiguity score Σ w·(1 − clarity). The rule twin is
a deterministic heuristic (ported/extended from aeip platform/services/ambiguity.ts); a model assessment (DSPy
ScoreAmbiguity) is blended per dimension by code — the model never outputs the final score.
"""
from __future__ import annotations

from collections.abc import Sequence

from .models import DIMENSION_WEIGHTS, QA, AmbiguityAssessment, Dimension, DimensionScore
from .text import (
    ACTORS,
    BEHAVIOUR_WORDS,
    CONSTRAINT_WORDS,
    EDGE_WORDS,
    GWT,
    SCOPE_LIMITS,
    SCOPE_WORDS,
    extract_ac_statements,
    lines,
    sentences,
    vague_terms,
)

ANSWERED_CLARITY = 0.9


def weighted_score(dims: Sequence[DimensionScore]) -> float:
    by = {d.dimension: d.clarity for d in dims}
    s = sum(w * (1.0 - by.get(d, 0.0)) for d, w in DIMENSION_WEIGHTS.items())
    return round(min(1.0, max(0.0, s)), 4)


def answered_dimensions(answered: Sequence[QA]) -> set[Dimension]:
    return {d for qa in answered if len(qa.answer.strip()) >= 2 and (d := qa.dimension()) is not None}


def corpus(request: str, answered: Sequence[QA]) -> str:
    return "\n".join([request, *(qa.answer for qa in answered if qa.answer.strip())])


def _clamp(x: float) -> float:
    return round(min(1.0, max(0.0, x)), 3)


def rule_dimensions(request: str, answered: Sequence[QA] = ()) -> list[DimensionScore]:
    text = corpus(request, answered)
    ls = lines(request)
    first = ls[0] if ls else ""
    vague = vague_terms(text)
    sents = sentences(text)
    out: dict[Dimension, DimensionScore] = {}

    goal = 0.3
    if len(first.split()) >= 4:
        goal = 0.7
    if any(k in text.lower() for k in ("so that", "in order to", "because", "so users can", "goal")):
        goal += 0.2
    goal -= 0.1 * len(vague)
    out[Dimension.GOAL] = DimensionScore(dimension=Dimension.GOAL, clarity=_clamp(goal),
                                         rationale=f"first line '{first[:60]}'; vague terms: {vague or 'none'}")

    actors = sorted({m.group(0).lower() for m in ACTORS.finditer(text)})
    out[Dimension.USERS] = DimensionScore(dimension=Dimension.USERS, clarity=1.0 if actors else 0.2,
                                          rationale=f"actors: {actors or 'none named'}")

    scope = 0.2 if len(request.strip()) < 40 else 0.4
    if SCOPE_WORDS.search(text):
        scope += 0.3
    if SCOPE_LIMITS.search(text):
        scope += 0.3
    out[Dimension.SCOPE] = DimensionScore(dimension=Dimension.SCOPE, clarity=_clamp(scope),
                                          rationale="components/limits named" if scope >= 0.7 else "scope unclear")

    beh = sum(1 for s in sents if BEHAVIOUR_WORDS.search(s))
    beh_c = {0: 0.1, 1: 0.5, 2: 0.75}.get(beh, 1.0) - 0.1 * len(vague)
    out[Dimension.BEHAVIOUR] = DimensionScore(dimension=Dimension.BEHAVIOUR, clarity=_clamp(beh_c),
                                              rationale=f"{beh} behavioural statement(s)")

    edges = len({m.group(0).lower() for m in EDGE_WORDS.finditer(text)})
    out[Dimension.EDGE_CASES] = DimensionScore(dimension=Dimension.EDGE_CASES,
                                               clarity={0: 0.1, 1: 0.6}.get(edges, 1.0),
                                               rationale=f"{edges} failure/edge signal(s)")

    acs = extract_ac_statements(text)
    ac_c = 1.0 if GWT.search(text) else {0: 0.0, 1: 0.6}.get(len(acs), 1.0)
    out[Dimension.ACCEPTANCE] = DimensionScore(dimension=Dimension.ACCEPTANCE, clarity=ac_c,
                                               rationale=f"{len(acs)} acceptance statement(s)")

    cons = len({m.group(0).lower() for m in CONSTRAINT_WORDS.finditer(text)})
    out[Dimension.CONSTRAINTS] = DimensionScore(dimension=Dimension.CONSTRAINTS,
                                                clarity={0: 0.3, 1: 0.7}.get(cons, 1.0),
                                                rationale=f"{cons} constraint signal(s)")

    for d in answered_dimensions(answered):
        if out[d].clarity < ANSWERED_CLARITY:
            out[d] = DimensionScore(dimension=d, clarity=ANSWERED_CLARITY, rationale="answered in clarification")
    return [out[d] for d in Dimension]


def rule_assessment(request: str, answered: Sequence[QA] = ()) -> AmbiguityAssessment:
    dims = rule_dimensions(request, answered)
    return AmbiguityAssessment(dimensions=dims, score=weighted_score(dims), source="rule")


def blend(rule: AmbiguityAssessment, model_dims: Sequence[DimensionScore],
          answered: Sequence[QA] = ()) -> AmbiguityAssessment:
    """Per-dimension mean of rule and model clarity; answered dimensions keep their floor. CODE computes the score."""
    by_model = {d.dimension: d for d in model_dims}
    if set(by_model) != set(Dimension):
        raise ValueError(f"model assessment must cover all dimensions, got {sorted(by_model)}")
    floors = answered_dimensions(answered)
    dims: list[DimensionScore] = []
    for r in rule.dimensions:
        m = by_model[r.dimension]
        c = (r.clarity + m.clarity) / 2
        if r.dimension in floors:
            c = max(c, ANSWERED_CLARITY)
        dims.append(DimensionScore(dimension=r.dimension, clarity=_clamp(c),
                                   rationale=f"rule: {r.rationale}; model: {m.rationale}"[:400]))
    return AmbiguityAssessment(dimensions=dims, score=weighted_score(dims), source="blend")
