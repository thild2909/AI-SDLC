"""Product Discovery (docs/03 §4.1, G0; method re-authored from Easy-Vibe — Double Diamond, Jobs-To-Be-Done, Mom Test).

Discovery runs BEFORE clarification/spec: it asks "which problem, for whom, in which workflow, with which data, to support
which decisions, measured how?" instead of turning the first request sentence into a PRD.

Output: a typed `DiscoveryBrief` (problem, JTBD jobs, stakeholders, current workflow, data sources, decisions supported,
success metrics, MoSCoW scope, assumptions) + readiness for the risk tier.

Code-owned rules (a model may help EXTRACT, it never decides):
- Mom Test evidence classification: every assumption is classified by CODE as `behaviour` / `data` (observed past
  behaviour, measured fact → validated) or `opinion` / `speculation` (what someone thinks or predicts → unvalidated).
  Unvalidated assumptions carry a probe: a question about past behaviour that would validate or refute them.
- Double Diamond: the brief is in the `discover` phase (problem space still divergent) until the problem, at least one
  job and at least one success metric are known; then it is `define` (converged, ready for a solution spec).
- Readiness: the risk tier decides which topics are required (rigor ladder); a missing topic is a `DiscoveryGap`.
- Spec integration (`apply_discovery`): unvalidated assumptions and gaps become spec open questions (blocking from T3,
  where the tier profile already demands a threat model and human review), WON'T-have scope becomes non-goals, success
  metrics become constraints. Nothing in the brief is promoted to a requirement without an acceptance criterion.
"""
from __future__ import annotations

import re
from collections.abc import Sequence
from enum import StrEnum
from typing import Literal

from pydantic import BaseModel, Field

from msn_ai.core.vocabulary import RiskTier, at_least

from .models import QA, OpenQuestion, SpecDraft
from .text import ACTORS, NON_GOAL, lines, sentences, tokens


class EvidenceKind(StrEnum):
    BEHAVIOUR = "behaviour"      # observed past behaviour ("every Monday the dispatcher exports …")
    DATA = "data"                # measured fact ("38% of orders …", "logs show …")
    OPINION = "opinion"          # what someone thinks / wants ("users would love …", "I think …")
    SPECULATION = "speculation"  # a prediction ("this will probably double sign-ups")


VALIDATED_KINDS = frozenset({EvidenceKind.BEHAVIOUR, EvidenceKind.DATA})


class DiscoveryTopic(StrEnum):
    PROBLEM = "problem"
    USERS = "users"
    JOBS = "jobs"
    CURRENT_WORKFLOW = "current_workflow"
    DATA_SOURCES = "data_sources"
    DECISIONS = "decisions"
    SUCCESS_METRICS = "success_metrics"
    EVIDENCE = "evidence"


StakeholderRole = Literal["user", "operator", "approver", "buyer", "affected"]


class Job(BaseModel):
    """Jobs-To-Be-Done: When <situation>, I want to <motivation>, so I can <outcome>."""

    id: str = Field(pattern=r"^JOB-\d+$")
    actor: str = ""
    situation: str = ""
    motivation: str = Field(min_length=3)
    outcome: str = ""


class Stakeholder(BaseModel):
    name: str
    role: StakeholderRole


class Assumption(BaseModel):
    id: str = Field(pattern=r"^ASM-\d+$")
    statement: str = Field(min_length=5)
    evidence: EvidenceKind
    probe: str = ""  # Mom Test question about past behaviour that would validate / refute it
    evidence_note: str = ""  # the answer that supplied behaviour/data evidence
    risk_accepted_by: str = ""  # a human explicitly accepted proceeding on this unvalidated assumption

    @property
    def validated(self) -> bool:
        return self.evidence in VALIDATED_KINDS

    @property
    def open(self) -> bool:
        return not self.validated and not self.risk_accepted_by


class DiscoveryGap(BaseModel):
    topic: DiscoveryTopic
    question: str
    why: str


class MoSCoW(BaseModel):
    must: list[str] = Field(default_factory=list)
    should: list[str] = Field(default_factory=list)
    could: list[str] = Field(default_factory=list)
    wont: list[str] = Field(default_factory=list)


class DiscoveryBrief(BaseModel):
    problem: str = ""
    jobs: list[Job] = Field(default_factory=list)
    stakeholders: list[Stakeholder] = Field(default_factory=list)
    current_workflow: list[str] = Field(default_factory=list)
    data_sources: list[str] = Field(default_factory=list)
    decisions_supported: list[str] = Field(default_factory=list)
    success_metrics: list[str] = Field(default_factory=list)
    scope: MoSCoW = Field(default_factory=MoSCoW)
    assumptions: list[Assumption] = Field(default_factory=list)
    source: Literal["rule", "model", "blend"] = "rule"

    @property
    def phase(self) -> Literal["discover", "define"]:
        """Double Diamond: converged (define) once problem, a job and a success metric are known."""
        return "define" if self.problem and self.jobs and self.success_metrics else "discover"

    def unvalidated(self) -> list[Assumption]:
        """Assumptions still needing evidence (opinions / predictions nobody validated or explicitly accepted)."""
        return [a for a in self.assumptions if a.open]


class DiscoveryResult(BaseModel):
    brief: DiscoveryBrief
    tier: RiskTier
    required: list[DiscoveryTopic]
    gaps: list[DiscoveryGap]
    phase: Literal["discover", "define"]
    ready: bool


# ====================================================================== rule twin (deterministic extraction)
_PROBLEM = re.compile(r"\b(problems?|pain|struggl\w*|can(?:'|no)t|cannot|unable|takes? too long|too slow|manual(?:ly)?|"
                      r"error[- ]prone|mistakes?|lack\w*|no way to|hard to|difficult|delays?|miss(?:es|ed|ing)?|"
                      r"lose|losing|waste\w*|blind)\b", re.IGNORECASE)
_STORY = re.compile(r"^\s*(?:[-*•]\s*)?as an?\s+(?P<who>[^,]+?),?\s+I\s+(?:want|need|would like)\s+(?:to\s+)?"
                    r"(?P<what>.+?)(?:,?\s+so(?:\s+that)?\s+(?P<why>.+?))?\.?$", re.IGNORECASE)
_JTBD = re.compile(r"^\s*(?:[-*•]\s*)?when\s+(?P<sit>.+?),\s*(?:I|we|they)\s+(?:want|need)\s+(?:to\s+)?"
                   r"(?P<what>.+?)(?:,?\s+so(?:\s+that)?\s+(?:I|we|they)?\s*(?:can\s+)?(?P<why>.+?))?\.?$",
                   re.IGNORECASE)
_WORKFLOW = re.compile(r"\b(currently|today|right now|at the moment|existing|manually|spreadsheets?|excel|by e-?mail|"
                       r"by phone|whatsapp|paper|we use|is done by|every (?:day|week|month|morning|monday)|each "
                       r"(?:day|week|month))\b", re.IGNORECASE)
_DATA_SOURCE = re.compile(r"\b(?:from|via|in|out of)\s+(?:the|our|their)?\s*(?P<src>(?:[\w-]+\s){0,2}?"
                          r"(?:api|database|db|erp|crm|wms|tms|csv|spreadsheets?|logs?|events?|warehouse|data lake|feed|"
                          r"sensors?|gps|telemetry|webhooks?|queue|sftp|exports?)"
                          r"(?:\s(?:api|feed|database|db|exports?|events?|logs?))?)\b", re.IGNORECASE)
_DATA_TECH = re.compile(r"\b(salesforce|sap|hubspot|netsuite|shopify|stripe|postgres\w*|mysql|bigquery|snowflake|"
                        r"kafka|s3|google sheets|airtable|jira|zendesk)\b", re.IGNORECASE)
_DECISION = re.compile(r"\b(decid\w*|decisions?|prioriti[sz]\w*|choose|allocat\w*|dispatch\w*|approv\w*|escalat\w*|"
                       r"plan(?:ning)? (?:capacity|routes?|staff)|so (?:that )?(?:managers?|ops|operators?|we|they) can)\b",
                       re.IGNORECASE)
_METRIC = re.compile(r"(\b\d+(?:\.\d+)?\s?%|\b(reduce[sd]?|increase[sd]?|cut|improve[sd]? .* by|kpi|metric|measured? by|"
                     r"success (?:is|means|=)|target|sla|nps|conversion|retention|churn|within \d+|under \d+|less than "
                     r"\d+|at most \d+)\b)", re.IGNORECASE)
_OPINION = re.compile(r"\b(I think|we think|I believe|we believe|I feel|would (?:love|like|want|use|pay)|users? "
                      r"(?:want|love|like|need|prefer)s?|customers? (?:want|love|like|prefer)s?|everyone (?:wants|needs)|"
                      r"(?:obviously|clearly) (?:need|want)|should be (?:popular|easy))\b", re.IGNORECASE)
_SPECULATION = re.compile(r"\b(will (?:probably|likely|definitely)|probably|likely|might|could (?:increase|double|grow)|"
                          r"expect(?:ed)? to|should (?:increase|double|boost|grow)|guess)\b", re.IGNORECASE)
_EVIDENCE = re.compile(r"\b(last (?:week|month|quarter|year)|in the past|observed|we measured|data shows?|logs? show|"
                       r"analytics show|according to|tickets?|interview(?:s|ed)?|survey(?:ed)? \d+|support (?:requests|"
                       r"tickets)|incidents?|audit(?:ed)?|\d+ (?:times|orders|users|customers|tickets|complaints|hours))\b",
                       re.IGNORECASE)
_MOSCOW = re.compile(r"^\s*(?:[-*•]\s*)?(?P<k>must(?:[- ]have)?|should(?:[- ]have)|could(?:[- ]have)?|nice to have|"
                     r"won'?t(?:[- ]have)?|not now|later)\s*[:\-]\s*(?P<x>.+)$", re.IGNORECASE)
_APPROVER = re.compile(r"\b(approvers?|managers?|leads?|directors?|owners?|reviewers?|compliance|legal|finance)\b",
                       re.IGNORECASE)
_OPERATOR = re.compile(r"\b(admins?|administrators?|operators?|staff|support|ops|dispatchers?|agents?)\b", re.IGNORECASE)
_BUYER = re.compile(r"\b(buyers?|clients?|sponsors?|budget holders?)\b", re.IGNORECASE)


def _clean(s: str) -> str:
    return re.sub(r"^\s*(?:[-*•]|\d+[.)])\s*", "", s).strip().rstrip(".")


def _uniq(xs: Sequence[str], limit: int = 12) -> list[str]:
    out: list[str] = []
    for x in xs:
        x = _clean(x)
        if x and x.lower() not in {o.lower() for o in out}:
            out.append(x)
    return out[:limit]


def classify_evidence(statement: str) -> EvidenceKind | None:
    """Mom Test classification by code. None = not an assumption (plain requirement text)."""
    evidenced = bool(_EVIDENCE.search(statement))
    if _OPINION.search(statement):
        return EvidenceKind.DATA if evidenced and re.search(r"\d", statement) else EvidenceKind.OPINION
    if _SPECULATION.search(statement):
        return EvidenceKind.DATA if evidenced and re.search(r"\d", statement) else EvidenceKind.SPECULATION
    if evidenced:
        return EvidenceKind.DATA if re.search(r"\d", statement) else EvidenceKind.BEHAVIOUR
    return None


def probe_for(statement: str, kind: EvidenceKind) -> str:
    """A short, plain question that lets the requester confirm or correct an unvalidated assumption, quoting the
    statement itself (never a bag of keywords or 'would you use it?')."""
    if kind in VALIDATED_KINDS:
        return ""
    st = _clean(statement).rstrip(".!?;: ")
    return f"Please confirm: {st}. Is this still true, and is anything missing?"


#: the request states a decision as settled: such statements are not assumptions to question
_FIXED = re.compile(r"\b(?:(?:is|are|was|were)\s+(?:now\s+)?final|final\s+decisions?|decisions?\s+(?:is|are)\s+final|"
                    r"(?:do\s+not|don'?t|never)\s+re-?open|not\s+up\s+for\s+(?:debate|discussion)|non[- ]negotiable|"
                    r"already\s+(?:decided|agreed|approved)|no\s+(?:further\s+|more\s+)?clarifications?\s+(?:is\s+|are\s+)?"
                    r"(?:needed|required|necessary))\b", re.IGNORECASE)
FIXED_DECISION = "requester (stated as a fixed decision)"


def _fixed(statement: str, request: str) -> bool:
    """A statement the requester declared final ("final", "do not reopen"), or any request statement when the request
    says no clarification is needed / its decisions are final."""
    if _FIXED.search(statement):
        return True
    if not request or not _FIXED.search(request):
        return False
    st, req = tokens(statement), tokens(request)
    return bool(st) and len(st & req) / len(st) >= 0.8


def _settle(a: Assumption, request: str) -> Assumption:
    if a.open and _fixed(a.statement, request):
        return a.model_copy(update={"risk_accepted_by": FIXED_DECISION, "probe": ""})
    return a


def _stakeholder_role(actor: str) -> StakeholderRole:
    if _APPROVER.search(actor):
        return "approver"
    if _BUYER.search(actor):
        return "buyer"
    if _OPERATOR.search(actor):
        return "operator"
    return "user"


def _jobs(text: str) -> list[Job]:
    out: list[Job] = []
    for ln in lines(text):
        m = _STORY.match(ln)
        if m:
            out.append(Job(id=f"JOB-{len(out) + 1}", actor=m.group("who").strip(), motivation=m.group("what").strip(),
                           outcome=(m.group("why") or "").strip()))
            continue
        m = _JTBD.match(ln)
        if m:
            out.append(Job(id=f"JOB-{len(out) + 1}", situation=m.group("sit").strip(),
                           motivation=m.group("what").strip(), outcome=(m.group("why") or "").strip()))
    return out


def _scope(text: str) -> MoSCoW:
    s = MoSCoW()
    for ln in lines(text):
        m = _MOSCOW.match(ln)
        if m:
            k = m.group("k").lower()
            items = [x.strip() for x in re.split(r"[;,]", m.group("x")) if x.strip()]
            bucket = (s.must if k.startswith("must") else s.should if k.startswith("should")
                      else s.wont if k.startswith(("won", "not now", "later")) else s.could)
            bucket.extend(items)
            continue
        n = NON_GOAL.match(ln)
        if n:
            s.wont.extend(x.strip() for x in re.split(r"[;,]", n.group("x")) if x.strip())
    return MoSCoW(must=_uniq(s.must), should=_uniq(s.should), could=_uniq(s.could), wont=_uniq(s.wont))


def corpus(request: str, answered: Sequence[QA] = ()) -> str:
    return "\n".join([request, *(qa.answer for qa in answered if qa.answer.strip())])


_ACCEPT = re.compile(r"\b(accept(?:ed)? (?:the )?risk|proceed anyway|known risk|go ahead without|we accept)\b",
                     re.IGNORECASE)


def _answer_for(statement: str, answered: Sequence[QA]) -> QA | None:
    """The answer to the discovery open question that quoted this assumption (questions echo the statement)."""
    return next((qa for qa in answered if statement in (qa.question or "") and len(qa.answer.split()) >= 2), None)


def _reconcile(a: Assumption, answered: Sequence[QA]) -> Assumption:
    """An answer validates an assumption only with behaviour/data evidence (Mom Test), or a human accepts the risk."""
    qa = _answer_for(a.statement, answered)
    if qa is None or a.validated:
        return a
    kind = classify_evidence(qa.answer)
    if kind in VALIDATED_KINDS:
        return a.model_copy(update={"evidence": kind, "evidence_note": qa.answer.strip()[:500], "probe": ""})
    if _ACCEPT.search(qa.answer):
        return a.model_copy(update={"risk_accepted_by": "human", "evidence_note": qa.answer.strip()[:500]})
    return a


def rule_brief(request: str, answered: Sequence[QA] = ()) -> DiscoveryBrief:
    text = corpus(request, answered)
    sents = sentences(text)
    req_sents = sentences(request)  # assumptions come from the REQUEST only: answers can validate, never add new ones
    problem = next((_clean(s) for s in sents if _PROBLEM.search(s)), "")
    jobs = _jobs(text)
    actors: list[str] = [m.group(0) for m in ACTORS.finditer(text)]
    actors += [j.actor for j in jobs if j.actor]
    stakeholders: list[Stakeholder] = []
    for a in _uniq([re.sub(r"^as an?\s+", "", a, flags=re.IGNORECASE) for a in actors], limit=8):
        name = a.lower()
        if name.endswith("s") and name[:-1] in {s.name for s in stakeholders}:
            continue
        stakeholders.append(Stakeholder(name=name, role=_stakeholder_role(name)))
    data_sources = _uniq([m.group("src") for m in _DATA_SOURCE.finditer(text)]
                         + [m.group(0) for m in _DATA_TECH.finditer(text)])
    assumptions: list[Assumption] = []
    for s in req_sents:
        kind = classify_evidence(s)
        if kind is None:
            continue
        st = _clean(s)
        if len(st) < 5 or any(a.statement == st for a in assumptions):
            continue
        assumptions.append(_settle(_reconcile(Assumption(id=f"ASM-{len(assumptions) + 1}", statement=st, evidence=kind,
                                                         probe=probe_for(st, kind)), answered), request))
    return DiscoveryBrief(
        problem=problem, jobs=jobs, stakeholders=stakeholders,
        current_workflow=_uniq([s for s in sents if _WORKFLOW.search(s)]), data_sources=data_sources,
        decisions_supported=_uniq([s for s in sents if _DECISION.search(s)]),
        success_metrics=_uniq([s for s in sents if _METRIC.search(s)]), scope=_scope(text),
        assumptions=assumptions[:20], source="rule")


# ====================================================================== readiness (rigor ladder)
_DATA_HEAVY = re.compile(r"\b(dashboard|report\w*|analytics|monitor\w*|kpi|metrics?|insights?|forecast\w*|"
                         r"visuali[sz]\w*|chart)\b", re.IGNORECASE)


def required_topics(tier: RiskTier, request: str = "") -> list[DiscoveryTopic]:
    """Which discovery topics the tier demands (Easy-Vibe rigor ladder, re-authored)."""
    req: list[DiscoveryTopic] = []
    if at_least(tier, RiskTier.T1):
        req += [DiscoveryTopic.PROBLEM, DiscoveryTopic.USERS]
    if at_least(tier, RiskTier.T2):
        req += [DiscoveryTopic.SUCCESS_METRICS, DiscoveryTopic.CURRENT_WORKFLOW]
        if _DATA_HEAVY.search(request):  # data products: where the data comes from and which decisions it serves
            req += [DiscoveryTopic.DATA_SOURCES, DiscoveryTopic.DECISIONS]
    if at_least(tier, RiskTier.T3):
        req += [DiscoveryTopic.JOBS, DiscoveryTopic.EVIDENCE]
    return list(dict.fromkeys(req))


_GAP_TEXT: dict[DiscoveryTopic, tuple[str, str]] = {
    DiscoveryTopic.PROBLEM: ("What problem does this solve, and what happens today when it is not solved?",
                             "a solution without a stated problem cannot be validated"),
    DiscoveryTopic.USERS: ("Who exactly uses this, and who approves, operates or is affected by it?",
                           "requirements differ per stakeholder"),
    DiscoveryTopic.JOBS: ("Describe the job: when <situation>, the user wants to <motivation>, so they can <outcome>.",
                          "Jobs-To-Be-Done anchors scope to the user's real goal"),
    DiscoveryTopic.CURRENT_WORKFLOW: ("How is this done today (tools, steps, people), and where does it break?",
                                      "the current workflow is the baseline the change must beat"),
    DiscoveryTopic.DATA_SOURCES: ("Where does the data come from (systems, owners, freshness, access)?",
                                  "a data product is only as good as its sources"),
    DiscoveryTopic.DECISIONS: ("Which decisions will people make with this, and how often?",
                               "it defines what must be shown and how fresh it must be"),
    DiscoveryTopic.SUCCESS_METRICS: ("How will we know it worked? Name a measurable target and its baseline.",
                                     "success must be measurable to be verifiable"),
    DiscoveryTopic.EVIDENCE: ("What observed behaviour or data (not opinions) shows this problem is real?",
                              "Mom Test: opinions and predictions are not evidence"),
}


def _present(brief: DiscoveryBrief, t: DiscoveryTopic) -> bool:
    match t:
        case DiscoveryTopic.PROBLEM:
            return bool(brief.problem)
        case DiscoveryTopic.USERS:
            return bool(brief.stakeholders)
        case DiscoveryTopic.JOBS:
            return bool(brief.jobs)
        case DiscoveryTopic.CURRENT_WORKFLOW:
            return bool(brief.current_workflow)
        case DiscoveryTopic.DATA_SOURCES:
            return bool(brief.data_sources)
        case DiscoveryTopic.DECISIONS:
            return bool(brief.decisions_supported)
        case DiscoveryTopic.SUCCESS_METRICS:
            return bool(brief.success_metrics)
        case DiscoveryTopic.EVIDENCE:
            return any(a.validated for a in brief.assumptions)
    return False  # pragma: no cover - exhaustive


def _gap_answered(t: DiscoveryTopic, answered: Sequence[QA]) -> bool:
    q = _GAP_TEXT[t][0]
    return any(q in (qa.question or "") and len(qa.answer.split()) >= 2 for qa in answered)


def assess(brief: DiscoveryBrief, tier: RiskTier, request: str = "", answered: Sequence[QA] = ()) -> DiscoveryResult:
    req = required_topics(tier, request)
    gaps = [DiscoveryGap(topic=t, question=_GAP_TEXT[t][0], why=_GAP_TEXT[t][1]) for t in req
            if not _present(brief, t) and not _gap_answered(t, answered)]
    return DiscoveryResult(brief=brief, tier=tier, required=req, gaps=gaps, phase=brief.phase, ready=not gaps)


# ====================================================================== model output → brief (code re-validates)
def merge_model_brief(rule: DiscoveryBrief, raw: dict[str, object], answered: Sequence[QA] = (),
                      request: str = "") -> DiscoveryBrief:
    """Blend a model extraction into the rule brief. The model may ADD content; code re-classifies every assumption's
    evidence (a model calling an opinion 'validated' is ignored) and re-numbers ids. Assumptions the request states as
    fixed decisions are settled, never questioned."""
    def strs(key: str) -> list[str]:
        v = raw.get(key)
        return [str(x) for x in v] if isinstance(v, list) else []

    def items(key: str) -> list[object]:
        v = raw.get(key)
        return list(v) if isinstance(v, list) else []

    jobs = list(rule.jobs)
    for j in items("jobs"):
        if isinstance(j, dict) and str(j.get("motivation", "")).strip():
            jobs.append(Job(id=f"JOB-{len(jobs) + 1}", actor=str(j.get("actor", "")),
                            situation=str(j.get("situation", "")), motivation=str(j["motivation"]),
                            outcome=str(j.get("outcome", ""))))
    stakeholders = list(rule.stakeholders)
    for s in items("stakeholders"):
        if isinstance(s, dict) and str(s.get("name", "")).strip():
            name = str(s["name"]).strip().lower()
            if name not in {x.name for x in stakeholders}:
                stakeholders.append(Stakeholder(name=name, role=_stakeholder_role(name)))
    assumptions = list(rule.assumptions)
    for st in strs("assumptions"):
        st = _clean(st)
        if len(st) < 5 or any(a.statement.lower() == st.lower() for a in assumptions):
            continue
        kind = classify_evidence(st) or EvidenceKind.OPINION  # an unevidenced assumption is an opinion
        assumptions.append(_settle(_reconcile(Assumption(id=f"ASM-{len(assumptions) + 1}", statement=st, evidence=kind,
                                                         probe=probe_for(st, kind)), answered), request))
    return DiscoveryBrief(
        problem=rule.problem or _clean(str(raw.get("problem") or "")), jobs=jobs, stakeholders=stakeholders,
        current_workflow=_uniq([*rule.current_workflow, *strs("current_workflow")]),
        data_sources=_uniq([*rule.data_sources, *strs("data_sources")]),
        decisions_supported=_uniq([*rule.decisions_supported, *strs("decisions_supported")]),
        success_metrics=_uniq([*rule.success_metrics, *strs("success_metrics")]), scope=rule.scope,
        assumptions=assumptions[:20], source="blend")


# ====================================================================== spec integration
#: open-question text for an unvalidated assumption (the statement is quoted so an answer can be matched back to it)
ASSUMPTION_QUESTION = "Confirm the assumption: {statement}"
#: constraint label for a success metric; derive_requirements strips it and files the metric as a business requirement
SUCCESS_METRIC_PREFIX = "Success metric:"


def gap_question(g: DiscoveryGap) -> str:
    return f"{g.question} Why it matters: {g.why}."


def assumption_question(a: Assumption) -> str:
    return ASSUMPTION_QUESTION.format(statement=a.statement.rstrip(".!?;: "))


def apply_discovery(spec: SpecDraft, result: DiscoveryResult) -> SpecDraft:
    """Carry discovery into the spec: gaps + unvalidated assumptions → open questions (blocking from T3), WON'T-have
    scope → non-goals, success metrics → constraints. Question texts are plain prose for the requester (no tags or
    evidence labels). Idempotent (re-applying does not duplicate)."""
    blocking = at_least(result.tier, RiskTier.T3)
    have = {q.text for q in spec.open_questions}
    extra: list[OpenQuestion] = []
    for text in [*(gap_question(g) for g in result.gaps), *(assumption_question(a) for a in result.brief.unvalidated())]:
        if text not in have:
            have.add(text)
            extra.append(OpenQuestion(id="OQ-0", text=text, owner="product", blocking=blocking))
    merged = [*spec.open_questions, *extra]
    oqs = [q.model_copy(update={"id": f"OQ-{i}"}) for i, q in enumerate(merged, start=1)]
    non_goals = _uniq([*spec.non_goals, *result.brief.scope.wont], limit=50)
    metrics = [f"{SUCCESS_METRIC_PREFIX} {m}" for m in result.brief.success_metrics]
    constraints = list(dict.fromkeys([*spec.constraints, *metrics]))
    return spec.model_copy(update={"open_questions": oqs, "non_goals": non_goals, "constraints": constraints})
