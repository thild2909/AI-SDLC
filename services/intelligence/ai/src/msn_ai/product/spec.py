"""Spec drafting (docs/03 §4.2; Easy-Vibe 4-layer spec): rule twin + normalisation of model drafts.

Code-owned invariants applied to EVERY draft (rule or model):
- ≥1 acceptance criterion, each with Given/When/Then, valid verification methods and min proof level ≥ tier floor;
- methods able to reach the proof level (P3 needs integration/api/e2e/...);
- behaviours in EARS, written as plain sentences ("When a user requests a reset, the system shall email a link." or
  "When <when>, <then>."), never upper-case WHEN/SHALL keywords; ids renumbered (AC-n, BHV-n, OQ-n); unanswered weak
  dimensions become open questions;
- human-facing statements (acceptance criteria, rules, constraints, behaviours) carry no leaked traceability prefix
  ("AC-19 (B19, R11): ..."): ids live in their own fields (text.strip_ref_prefix).
"""
from __future__ import annotations

import re
from collections.abc import Sequence
from typing import Any

from msn_ai.core.vocabulary import ProofLevel, RiskTier, at_least, coerce_level
from msn_ai.decision.profiles import TIER_PROFILES

from .ambiguity import rule_assessment
from .clarify import _BANK, is_blocking, rule_question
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
    lower_first,
    sentences,
    strip_ref_prefix,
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
        if DATA_WORDS.search(statement):
            m.append("integration_test")
    if at_least(tier, RiskTier.T3):
        m.append("security_scan")
    return ensure_reaches(ensure_ui_methods(statement, m, tier), min_proof(tier))


def ensure_ui_methods(statement: str, methods: Sequence[str], tier: RiskTier) -> list[str]:
    """UI acceptance criteria are proven through the UI (SDLC stage 4/6): from T2 a user-facing statement needs an
    e2e / visual / a11y method (a model draft proposing only unit tests is fixed up by code); T3+ also gets a11y."""
    ms = list(methods)
    if not at_least(tier, RiskTier.T2) or not UI_WORDS.search(statement):
        return ms
    if not any(m in ("e2e", "visual", "a11y") for m in ms):
        ms.append("e2e")
    if at_least(tier, RiskTier.T3) and "a11y" not in ms:
        ms.append("a11y")
    return ms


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


def readable_behaviour(when: str, then: str) -> str:
    """A behaviour as one plain sentence from an acceptance criterion's When/Then: "When <when>, <then>."."""
    w = re.sub(r"^\s*(?:when|if|whenever|once)\s+", "", when.strip(), flags=re.IGNORECASE).strip(" ,;").rstrip(".")
    t = re.sub(r"^\s*then\s+", "", then.strip(), flags=re.IGNORECASE).strip(" ,;").rstrip(".")
    return f"When {lower_first(w)}, {lower_first(t)}."


def ears_from(when: str, then: str) -> str:
    """EARS behaviour in sentence case: "When <when>, the system shall <response>." when the outcome is phrased as a
    system obligation, otherwise "When <when>, <then>." (no "THE SYSTEM SHALL ensure that ...")."""
    t = then.strip().rstrip(".")
    m = re.match(r"^(?:the system\s+)?(?:shall|should|must|will)\s+(?P<v>.+)$", t, flags=re.IGNORECASE)
    if m:
        w = re.sub(r"^\s*(?:when|if|whenever|once)\s+", "", when.strip(), flags=re.IGNORECASE).strip(" ,;").rstrip(".")
        return f"When {lower_first(w)}, the system shall {m.group('v').strip()}."
    return readable_behaviour(when, then)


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


_ASSUMED = re.compile(r"^\s*\[autopilot[^\]]*\]", re.IGNORECASE)
_DEFERRAL = re.compile(r"^\s*(?:i will\b|derive\b|keep the request as written|no additional input|answer in free text|"
                       r"assumed by autopilot|use the project standard)", re.IGNORECASE)
_BANK_LABELS = frozenset(o.strip().lower() for _q, opts, _r, _w in _BANK.values() for o in opts)
_IMPERATIVE = re.compile(r"^\s*(?:please\s+)?(?:create|add|build|implement|print|return|show|display|list|allow|"
                         r"support|provide|expose|store|save|validate|send|compute|calculate|generate|write|update|delete|"
                         r"remove|import|export|track|record|log in|sign up|register)\b", re.IGNORECASE)
_MODAL = re.compile(r"\b(?:must|shall|should)\b", re.IGNORECASE)


def user_answer(qa: QA) -> str:
    """The requirement content of an answer: "" for autopilot/assistant assumptions ("[autopilot assumption] ..."),
    deferrals ("I will list ...", "Derive ...") and bare option labels of the rule question bank. Those are decisions
    about HOW to proceed, never requirements (they used to become AC-1 and the slice / ownership path name)."""
    a = (qa.answer or "").strip()
    if not a or _ASSUMED.match(a) or _DEFERRAL.match(a) or a.lower() in _BANK_LABELS:
        return ""
    return a


def request_statements(request: str) -> list[str]:
    """Acceptance statements implied by a plain request without bullets / GWT: its imperative or must/should
    sentences ("Create hello.py ... prints exactly: Hello, MSN.", "Add test_hello.py ...")."""
    out = [x.strip() for x in sentences(request) if _IMPERATIVE.match(x) or _MODAL.search(x)]
    return [x for x in out if len(x) >= 10]


def rule_draft(request: str, answered: Sequence[QA], tier: RiskTier) -> SpecDraft:
    acc_answers = "\n".join(user_answer(qa) for qa in answered if qa.dimension() is Dimension.ACCEPTANCE)
    statements = extract_ac_statements(request) or request_statements(request)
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
        st = strip_ref_prefix(st)
        g, w, t = split_gwt(st)
        acs.append(AcceptanceCriterion(ac_id=f"AC-{i}", statement=st, given=g, when=w, then=t,
                                       verification_methods=methods_for(st, tier),  # type: ignore[arg-type]
                                       min_proof_level=proof))
        behaviours.append(Behaviour(id=f"BHV-{i}", ears=ears_from(w, t)))
    ac_set = set(statements)
    sents = [s for s in sentences(request) if s not in ac_set and not any(s in a or a in s for a in ac_set)]
    rules = [s for s in sents if RULE_WORDS.search(s)]
    constraints = [s for s in sents if CONSTRAINT_WORDS.search(s) and s not in rules]
    constraints += [f"{qa.question or 'constraint'}: {user_answer(qa)}" for qa in answered
                    if qa.dimension() in (Dimension.CONSTRAINTS, Dimension.SCOPE) and user_answer(qa)]
    first = lines(request)[0] if lines(request) else request
    goal_extra = next((user_answer(qa) for qa in answered if qa.dimension() is Dimension.GOAL and user_answer(qa)), "")
    goal = (first if not goal_extra else f"{first} — {goal_extra}")[:400]
    assessment = rule_assessment(request, answered)
    return SpecDraft(goal=goal, non_goals=_non_goals(request), behaviours=behaviours, rules=rules,
                     acceptance=acs, open_questions=open_questions_for(assessment, answered, request, tier),
                     constraints=constraints)


_EARS_LOOSE = re.compile(r"^\s*(?:[-*•]\s*|BHV-\d+[:.)]\s*)?(when|while|if|where|the)\b(.*?)\bshall\b(.*)$",
                         re.IGNORECASE | re.DOTALL)


def ears_normalize(b: object) -> str:
    """Model behaviours become one readable EARS sentence: "When a user ..., the system shall ...". Canonical upper-case
    EARS ("WHEN ... THE SYSTEM SHALL ...") is rewritten in sentence case; {trigger, response} objects are joined the
    same way; a "When <condition>, <outcome>." sentence without SHALL is kept; anything else stays as is (and is
    dropped by the Behaviour validator)."""
    if isinstance(b, dict):
        text = str(b.get("ears") or "")
        if not text:
            trig = str(b.get("trigger") or b.get("when") or b.get("condition") or "").strip()
            resp = str(b.get("response") or b.get("then") or b.get("shall") or "").strip()
            if trig and resp:
                return ears_from(trig, resp)
            text = f"The system shall {resp.rstrip('.')}." if resp else ""
    else:
        text = str(b)
    text = strip_ref_prefix(re.sub(r"^\s*[-*•]\s*", "", text))
    m = _EARS_LOOSE.match(text)
    if not m:
        return text.strip()
    kw, mid, rest = m.group(1), m.group(2), m.group(3).strip()
    rest = re.sub(r"^not\b", "not", rest, flags=re.IGNORECASE)
    if kw.lower() == "the":
        subject = " ".join(mid.split()).lower() if mid.strip().upper() == mid.strip() else " ".join(mid.split())
        out = f"The {subject} shall {rest}"
    else:
        cond = mid.strip()
        subject = ""
        sm = re.search(r",?\s*\bthe system\s*$", cond, flags=re.IGNORECASE)
        if sm:
            cond, subject = cond[:sm.start()], "the system"
        else:  # "If the token expires, it shall ..." keeps its own subject after the comma
            parts = cond.rsplit(",", 1)
            if len(parts) == 2 and parts[1].strip():
                cond, subject = parts[0], parts[1].strip()
        cond = cond.strip(" ,")
        if cond.upper() == cond:  # an all-caps condition is a shouted EARS template, not an acronym
            cond = cond.lower()
        out = f"{kw.capitalize()} {cond}, {subject} shall {rest}" if subject else f"{kw.capitalize()} {cond} shall {rest}"
    out = re.sub(r"\bSHALL NOT\b", "shall not", " ".join(out.split()))
    return out if out.endswith((".", "!", "?")) else f"{out}."


def normalize_draft(raw: dict[str, Any], tier: RiskTier) -> SpecDraft:
    """Validate a model draft with code-owned fix-ups (ids, proof floor, method coverage, EARS filter)."""
    proof = min_proof(tier)
    acs: list[AcceptanceCriterion] = []
    for i, a in enumerate(raw.get("acceptance") or [], start=1):
        level = coerce_level(ProofLevel, a.get("min_proof_level") or proof.value, proof)
        level = level if at_least(level, proof) else proof
        acs.append(AcceptanceCriterion(
            ac_id=f"AC-{i}", statement=strip_ref_prefix(str(a.get("statement", ""))), given=str(a.get("given", "")),
            when=str(a.get("when", "")), then=str(a.get("then", "")),
            verification_methods=ensure_reaches(ensure_ui_methods(str(a.get("statement", "")), list(a.get("verification_methods") or []), tier), level),  # type: ignore[arg-type]
            min_proof_level=level))
    behaviours: list[Behaviour] = []
    for b in raw.get("behaviours") or []:
        text = ears_normalize(b)
        try:
            behaviours.append(Behaviour(id=f"BHV-{len(behaviours) + 1}", ears=text))
        except ValueError:
            continue  # non-EARS behaviour is dropped (replay will flag the gap)
    if not behaviours:
        # The model left the behaviour layer out (it does so on long revision prompts): derive it from the acceptance
        # criteria's when/then so the spec keeps its EARS layer instead of failing G1 on "no EARS behaviours".
        for a in acs:
            if a.when.strip() and a.then.strip():
                try:
                    behaviours.append(Behaviour(id=f"BHV-{len(behaviours) + 1}", ears=ears_from(a.when, a.then)))
                except ValueError:
                    continue
    # Code decides what blocks G1, not the model: below T2 a model question is an assumption to record (the draft
    # still lists it), from T2 the model's blocking flag is honoured. A model marking every doubt "blocking" otherwise
    # kept G1 failing forever (16-19 blocking questions per T1 draft).
    may_block = at_least(tier, RiskTier.T2)
    oqs = [OpenQuestion(id=f"OQ-{i}", text=str(q.get("text", "")), owner=str(q.get("owner") or "product"),
                        blocking=may_block and bool(q.get("blocking", False)))
           for i, q in enumerate(raw.get("open_questions") or [], start=1) if isinstance(q, dict) and q.get("text")]
    return SpecDraft(goal=strip_ref_prefix(str(raw.get("goal", ""))),
                     non_goals=[strip_ref_prefix(str(x)) for x in raw.get("non_goals") or []],
                     behaviours=behaviours, rules=[strip_ref_prefix(str(x)) for x in raw.get("rules") or []],
                     acceptance=acs, open_questions=oqs,
                     constraints=[strip_ref_prefix(str(x)) for x in raw.get("constraints") or []])


def merge_open_questions(spec: SpecDraft, request: str, answered: Sequence[QA], tier: RiskTier) -> SpecDraft:
    """Add rule-detected open questions for weak, unanswered dimensions that the draft does not already cover."""
    have = {q.dimension for q in spec.open_questions if q.dimension}
    extra = [q for q in open_questions_for(rule_assessment(request, answered), answered, request, tier)
             if q.dimension not in have]
    merged = [*spec.open_questions, *extra]
    renum = [q.model_copy(update={"id": f"OQ-{i}"}) for i, q in enumerate(merged, start=1)]
    return spec.model_copy(update={"open_questions": renum})
