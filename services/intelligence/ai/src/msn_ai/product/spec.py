"""Spec drafting (docs/03 §4.2; Easy-Vibe 4-layer spec): rule twin + normalisation of model drafts.

Code-owned invariants applied to EVERY draft (rule or model):
- ≥1 acceptance criterion, each with Given/When/Then, valid verification methods and min proof level ≥ tier floor;
- methods able to reach the proof level (P3 needs integration/api/e2e/...);
- behaviours in EARS; ids renumbered (AC-n, BHV-n, OQ-n); unanswered weak dimensions become open questions.
"""
from __future__ import annotations

import re
from collections.abc import Sequence
from typing import Any

from msn_ai.core.vocabulary import ProofLevel, RiskTier, at_least
from msn_ai.decision.profiles import TIER_PROFILES

from .ambiguity import rule_assessment
from .clarify import is_blocking, rule_question
from .models import (
    METHOD_PROOF,
    QA,
    VERIFICATION_METHODS,
    AcceptanceCriterion,
    AmbiguityAssessment,
    Behaviour,
    Dimension,
    OpenQuestion,
    SpecDraft,
)
from .text import (
    API_WORDS,
    CONSTRAINT_WORDS,
    DATA_WORDS,
    GWT,
    NON_GOAL,
    RULE_WORDS,
    UI_WORDS,
    WHEN_CLAUSE,
    WHEN_NO_COMMA,
    extract_ac_statements,
    lines,
    sentences,
)


class SpecBlocked(ValueError):
    """No acceptance criteria could be derived (BLOCKED_SPEC): answer the acceptance clarification first."""


_P3_DEFAULT = "integration_test"


def min_proof(tier: RiskTier) -> ProofLevel:
    return TIER_PROFILES[tier].min_proof_level


def methods_for(statement: str, tier: RiskTier) -> list[str]:
    m = ["unit_test"]
    if at_least(tier, RiskTier.T2):
        if API_WORDS.search(statement):
            m.append("api_test")
        if UI_WORDS.search(statement):
            m.append("e2e")
        if DATA_WORDS.search(statement):
            m.append("integration_test")
    if at_least(tier, RiskTier.T3):
        m.append("security_scan")
    return ensure_reaches(m, min_proof(tier))


def ensure_reaches(methods: Sequence[str], level: ProofLevel) -> list[str]:
    ms = [m for m in dict.fromkeys(methods) if m in VERIFICATION_METHODS] or ["unit_test"]
    if not any(at_least(METHOD_PROOF[m], level) for m in ms):
        ms.append(_P3_DEFAULT if at_least(level, ProofLevel.P3) else "unit_test")
    return ms


def split_gwt(statement: str) -> tuple[str, str, str]:
    m = GWT.search(statement)
    if m:
        return m.group("given").strip(" ,;"), m.group("when").strip(" ,;"), m.group("then").strip(" ,;.")
    w = WHEN_CLAUSE.match(statement) or WHEN_NO_COMMA.match(statement)
    if w:
        return "the system is running with the change applied", w.group("cond").strip(), w.group("rest").strip(" .")
    return ("the system is running with the change applied", "the described action is performed",
            statement.strip(" ."))


def ears_from(when: str, then: str) -> str:
    t = then.strip().rstrip(".")
    m = re.match(r"^(?:the system\s+)?(?:shall|should|must|will)\s+(?P<v>.+)$", t, flags=re.IGNORECASE)
    return f"WHEN {when.strip()} THE SYSTEM SHALL {m.group('v') if m else 'ensure that ' + t}"


def _non_goals(request: str) -> list[str]:
    out: list[str] = []
    for ln in lines(request):
        m = NON_GOAL.match(ln)
        if m:
            out.extend(x.strip() for x in re.split(r"[;,]", m.group("x")) if x.strip())
    return out


def open_questions_for(assessment: AmbiguityAssessment, answered: Sequence[QA], request: str,
                       tier: RiskTier) -> list[OpenQuestion]:
    done = {qa.dimension() for qa in answered}
    out: list[OpenQuestion] = []
    for d in assessment.weakest():
        c = assessment.clarity(d)
        if d in done or c >= 0.5:
            continue
        q = rule_question(d, request, assessment, tier)
        out.append(OpenQuestion(id=f"OQ-{len(out) + 1}", text=q.text, owner="product", dimension=d,
                                blocking=is_blocking(d, c, tier) and d is not Dimension.CONSTRAINTS,
                                options=q.options, recommended=q.recommended))
    return out


def rule_draft(request: str, answered: Sequence[QA], tier: RiskTier) -> SpecDraft:
    acc_answers = "\n".join(qa.answer for qa in answered if qa.dimension() is Dimension.ACCEPTANCE)
    statements = extract_ac_statements(request)
    for s in [*extract_ac_statements(acc_answers),
              *(ln for ln in lines(acc_answers) if len(ln) > 10 and not ln.lower().startswith(("i will", "derive")))]:
        s = re.sub(r"^\s*(?:[-*•]|\d+[.)]|AC[-\s]?\d*[:.)])\s*", "", s).strip()
        if s and s not in statements:
            statements.append(s)
    statements = [s for s in statements if len(s) >= 10 and not NON_GOAL.match(s)]
    if not statements:
        raise SpecBlocked("no acceptance criteria could be derived; answer the acceptance clarification first")
    proof = min_proof(tier)
    acs: list[AcceptanceCriterion] = []
    behaviours: list[Behaviour] = []
    for i, st in enumerate(statements, start=1):
        g, w, t = split_gwt(st)
        acs.append(AcceptanceCriterion(ac_id=f"AC-{i}", statement=st, given=g, when=w, then=t,
                                       verification_methods=methods_for(st, tier),  # type: ignore[arg-type]
                                       min_proof_level=proof))
        behaviours.append(Behaviour(id=f"BHV-{i}", ears=ears_from(w, t)))
    ac_set = set(statements)
    sents = [s for s in sentences(request) if s not in ac_set and not any(s in a or a in s for a in ac_set)]
    rules = [s for s in sents if RULE_WORDS.search(s)]
    constraints = [s for s in sents if CONSTRAINT_WORDS.search(s) and s not in rules]
    constraints += [f"{qa.question or 'constraint'}: {qa.answer}" for qa in answered
                    if qa.dimension() in (Dimension.CONSTRAINTS, Dimension.SCOPE) and qa.answer.strip()]
    first = lines(request)[0] if lines(request) else request
    goal_extra = next((qa.answer for qa in answered if qa.dimension() is Dimension.GOAL and qa.answer.strip()), "")
    goal = (first if not goal_extra else f"{first} — {goal_extra}")[:400]
    assessment = rule_assessment(request, answered)
    return SpecDraft(goal=goal, non_goals=_non_goals(request), behaviours=behaviours, rules=rules,
                     acceptance=acs, open_questions=open_questions_for(assessment, answered, request, tier),
                     constraints=constraints)


def normalize_draft(raw: dict[str, Any], tier: RiskTier) -> SpecDraft:
    """Validate a model draft with code-owned fix-ups (ids, proof floor, method coverage, EARS filter)."""
    proof = min_proof(tier)
    acs: list[AcceptanceCriterion] = []
    for i, a in enumerate(raw.get("acceptance") or [], start=1):
        level = ProofLevel(a.get("min_proof_level") or proof.value)
        level = level if at_least(level, proof) else proof
        acs.append(AcceptanceCriterion(
            ac_id=f"AC-{i}", statement=str(a.get("statement", "")), given=str(a.get("given", "")),
            when=str(a.get("when", "")), then=str(a.get("then", "")),
            verification_methods=ensure_reaches(list(a.get("verification_methods") or []), level),  # type: ignore[arg-type]
            min_proof_level=level))
    behaviours: list[Behaviour] = []
    for b in raw.get("behaviours") or []:
        text = b if isinstance(b, str) else str(b.get("ears", ""))
        try:
            behaviours.append(Behaviour(id=f"BHV-{len(behaviours) + 1}", ears=text))
        except ValueError:
            continue  # non-EARS behaviour is dropped (replay will flag the gap)
    oqs = [OpenQuestion(id=f"OQ-{i}", text=str(q.get("text", "")), owner=str(q.get("owner") or "product"),
                        blocking=bool(q.get("blocking", False)))
           for i, q in enumerate(raw.get("open_questions") or [], start=1) if isinstance(q, dict) and q.get("text")]
    return SpecDraft(goal=str(raw.get("goal", "")), non_goals=[str(x) for x in raw.get("non_goals") or []],
                     behaviours=behaviours, rules=[str(x) for x in raw.get("rules") or []], acceptance=acs,
                     open_questions=oqs, constraints=[str(x) for x in raw.get("constraints") or []])


def merge_open_questions(spec: SpecDraft, request: str, answered: Sequence[QA], tier: RiskTier) -> SpecDraft:
    """Add rule-detected open questions for weak, unanswered dimensions that the draft does not already cover."""
    have = {q.dimension for q in spec.open_questions if q.dimension}
    extra = [q for q in open_questions_for(rule_assessment(request, answered), answered, request, tier)
             if q.dimension not in have]
    merged = [*spec.open_questions, *extra]
    renum = [q.model_copy(update={"id": f"OQ-{i}"}) for i, q in enumerate(merged, start=1)]
    return spec.model_copy(update={"open_questions": renum})
