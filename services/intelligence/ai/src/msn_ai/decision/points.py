"""Concrete judgment points: risk_tier, model_tier, needs_human, ambiguity_threshold, intent (docs/03 §3.1, §5.2).

Ported from aeip/packages/decision-plane/src/points.ts. Rule twins are pure functions; model judges ask fixed,
typed questions and CODE aggregates the answers.
"""
from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Literal

from msn_ai.core.vocabulary import AgentRole, Autonomy, RiskTier, SideEffect, at_least

from .plane import (
    Answers,
    ClosedQuestion,
    DecisionPlane,
    HumanOverride,
    JudgmentPoint,
    ModelJudge,
    Outcome,
    render_data,
)
from .profiles import (
    MODEL_TIER_ORDER,
    TIER_PROFILES,
    ModelTier,
    PolicyVerdict,
    compare_risk,
    default_side_effect_verdict,
    max_risk,
)

# ====================================================================================== risk_tier
SensitiveCategory = Literal["auth", "payment", "migration", "secrets", "pii", "infra"]


def _seg(words: str) -> re.Pattern[str]:
    return re.compile(rf"(^|[/._-])({words})([/._-]|s?$|s?[/._-])", re.IGNORECASE)


SENSITIVE_PATH_PATTERNS: dict[SensitiveCategory, re.Pattern[str]] = {
    "auth": _seg("auth|authn|authz|authentication|authorization|login|logout|session|oauth|oidc|sso|saml|jwt|"
                 "password|passwd|rbac|permission|acl|iam|mfa|2fa"),
    "payment": _seg("payment|billing|invoice|checkout|stripe|wallet|ledger|refund|subscription|pricing|payout"),
    "migration": re.compile(r"(^|/)(migrations?|migrate|schema)(/|\.|$)|\.sql$|alembic|flyway|liquibase", re.IGNORECASE),
    "secrets": re.compile(r"(^|[/._-])(secrets?|credentials?|vault|kms|keystore|certs?|tls|private[_-]?key)([/._-]|$)"
                          r"|(^|/)\.env(\.|$)|\.(pem|key|p12|pfx)$", re.IGNORECASE),
    "pii": _seg("pii|gdpr|ccpa|personal|customer[_-]?data|ssn|kyc|consent|dsar|anonymi[sz]e"),
    "infra": re.compile(r"(^|/)(terraform|infra|infrastructure|helm|k8s|kubernetes|deploy|deployment|"
                        r"\.github/workflows|cdk|pulumi)(/|$)|\.tf$|(^|/)Dockerfile$|docker-compose|(^|/)compose\.ya?ml$", re.IGNORECASE),
}
CATEGORY_TIER: dict[SensitiveCategory, RiskTier] = {
    "auth": RiskTier.T3, "payment": RiskTier.T3, "migration": RiskTier.T3, "secrets": RiskTier.T3,
    "pii": RiskTier.T3, "infra": RiskTier.T2,
}


@dataclass(frozen=True)
class RiskKeyword:
    pattern: re.Pattern[str]
    tier: RiskTier
    label: str


RISK_KEYWORDS: tuple[RiskKeyword, ...] = (
    RiskKeyword(re.compile(r"\b(production data|prod(uction)? (db|database)|customer data in prod|live data)\b", re.IGNORECASE),
                RiskTier.T4, "production data"),
    RiskKeyword(re.compile(r"\b(compliance|hipaa|pci(-dss)?|sox|iso ?27001|soc ?2|regulator(y)?)\b", re.IGNORECASE),
                RiskTier.T4, "compliance"),
    RiskKeyword(re.compile(r"\b(auth(entication|orization)?|login|sign[- ]?in|password|oauth|sso|permissions?|rbac|"
                           r"mfa|2fa|session)\b", re.IGNORECASE), RiskTier.T3, "auth"),
    RiskKeyword(re.compile(r"\b(payments?|billing|invoices?|refunds?|checkout|subscriptions?|pricing)\b", re.IGNORECASE),
                RiskTier.T3, "payment"),
    RiskKeyword(re.compile(r"\b(migrations?|schema change|backfill|alter table|data model change)\b", re.IGNORECASE),
                RiskTier.T3, "migration"),
    RiskKeyword(re.compile(r"\b(secrets?|credentials?|api keys?|encryption|(access|auth|api|refresh) tokens?)\b", re.IGNORECASE),
                RiskTier.T3, "secrets"),
    RiskKeyword(re.compile(r"\b(pii|gdpr|personal data|personally identifiable|ccpa)\b", re.IGNORECASE), RiskTier.T3, "pii"),
)
#: Greenfield builds ("from scratch", "new application", "initial schema"): data-loss keywords are capped.
GREENFIELD = re.compile(r"\b(from scratch|greenfield|brand[- ]new|new (?:web )?(?:app|application|project|service|system)|"
                        r"initial schema|bootstrap(?:ping)? (?:a|the) (?:project|app))\b", re.IGNORECASE)
DOC_PATH = re.compile(r"(\.(md|mdx|txt|rst|adoc)$)|(^|/)docs?/", re.IGNORECASE)
_MODULE_ROOTS = {"packages", "apps", "services", "libs", "modules", "src", "cmd", "internal"}


@dataclass(frozen=True)
class RiskFlags:
    production_data: bool = False
    compliance: bool = False
    data_migration: bool = False
    external_facing: bool = False
    infra_change: bool = False

    def any(self) -> bool:
        return any((self.production_data, self.compliance, self.data_migration, self.external_facing,
                    self.infra_change))


@dataclass(frozen=True)
class RiskSignals:
    title: str
    description: str = ""
    touched_paths: tuple[str, ...] = ()
    modules_affected: int | None = None  # from the KG; derived from paths when absent
    flags: RiskFlags = field(default_factory=RiskFlags)
    project_risk_floor: RiskTier | None = None
    human_override: tuple[RiskTier, str, str] | None = None  # (tier, by, reason)


def _norm(p: str) -> str:
    p = p.replace("\\", "/")
    return p.removeprefix("./")


def derive_modules(paths: Sequence[str]) -> int:
    mods: set[str] = set()
    for raw in paths:
        seg = _norm(raw).split("/")
        if len(seg) == 1:
            mods.add("(root)")
        elif seg[0] in _MODULE_ROOTS and len(seg) > 2:
            mods.add(f"{seg[0]}/{seg[1]}")
        else:
            mods.add(seg[0])
    return len(mods)


def sensitive_categories(paths: Sequence[str]) -> set[SensitiveCategory]:
    return {cat for p in paths for cat, rx in SENSITIVE_PATH_PATTERNS.items() if rx.search(_norm(p))}


def risk_rule(s: RiskSignals) -> Outcome[RiskTier]:
    tier = RiskTier.T1
    reasons: list[str] = []

    def bump(t: RiskTier, why: str) -> None:
        nonlocal tier
        if compare_risk(t, tier) > 0:
            tier = t
        reasons.append(f"{why} ⇒ ≥{t.value}")

    paths = list(s.touched_paths)
    text = f"{s.title}\n{s.description}"
    cats = sensitive_categories(paths)
    for c in sorted(cats):
        bump(CATEGORY_TIER[c], f"sensitive path ({c})")
    kw_hits = [k for k in RISK_KEYWORDS if k.pattern.search(text)]
    greenfield = bool(GREENFIELD.search(text)) and not paths and not s.flags.production_data
    for k in kw_hits:
        if k.label == "migration" and greenfield:
            # a schema migration of a NEW application runs on an empty database: no existing data can be lost
            bump(RiskTier.T2, "keyword (migration) in a greenfield build")
            continue
        bump(k.tier, f"keyword ({k.label})")
    code_paths = [p for p in paths if not DOC_PATH.search(_norm(p))]
    modules = s.modules_affected if s.modules_affected is not None else derive_modules(code_paths)
    if modules >= 2:
        bump(RiskTier.T2, f"{modules} modules affected")
    f = s.flags
    if f.production_data:
        bump(RiskTier.T4, "production data impact")
    if f.compliance:
        bump(RiskTier.T4, "compliance scope")
    if f.data_migration:
        bump(RiskTier.T3, "data migration")
    if f.external_facing:
        bump(RiskTier.T2, "external-facing change")
    if f.infra_change:
        bump(RiskTier.T2, "infrastructure change")
    docs_only = bool(paths) and all(DOC_PATH.search(_norm(p)) for p in paths)
    if docs_only and not cats and not kw_hits and not f.any() and modules <= 1:
        tier = RiskTier.T0
        reasons.append("documentation-only change ⇒ T0")
    if not paths and not reasons:
        reasons.append("no touched paths known ⇒ default T1")
    if paths and not reasons:
        reasons.append("single module, no sensitive signals ⇒ T1")
    if s.project_risk_floor is not None and compare_risk(s.project_risk_floor, tier) > 0:
        tier = s.project_risk_floor
        reasons.append(f"project risk floor {s.project_risk_floor.value}")
    return Outcome(tier, tuple(reasons))


def _risk_aggregate(a: Answers, s: RiskSignals) -> Outcome[RiskTier]:
    tier = RiskTier.T1
    reasons: list[str] = []

    def bump(t: RiskTier, why: str) -> None:
        nonlocal tier
        tier = max_risk(tier, t)
        reasons.append(f"{why} ⇒ ≥{t.value}")

    if a["cross_module"]:
        bump(RiskTier.T2, "model: cross-module")
    blast = int(a["blast_radius"])
    if blast >= 5:
        bump(RiskTier.T3, "model: blast radius 5")
    elif blast >= 4:
        bump(RiskTier.T2, f"model: blast radius {blast}")
    for q, label in (("touches_auth", "auth"), ("touches_payment", "payment"), ("touches_secrets", "secrets"),
                     ("touches_pii", "pii"), ("data_migration", "migration")):
        if a[q]:
            bump(RiskTier.T3, f"model: {label}")
    if a["production_data_impact"]:
        bump(RiskTier.T4, "model: production data")
    if a["compliance_scope"]:
        bump(RiskTier.T4, "model: compliance")
    if a["docs_only"] and not reasons:
        tier = RiskTier.T0
        reasons.append("model: documentation only ⇒ T0")
    if not reasons:
        reasons.append("model: no sensitive signals ⇒ T1")
    if s.project_risk_floor is not None:
        tier = max_risk(tier, s.project_risk_floor)
    return Outcome(tier, tuple(reasons))


def _risk_override(s: RiskSignals) -> HumanOverride[RiskTier] | None:
    if s.human_override is None:
        return None
    t, by, reason = s.human_override
    return HumanOverride(RiskTier(t), by, reason)


RISK_TIER_POINT: JudgmentPoint[RiskSignals, RiskTier] = JudgmentPoint(
    id="risk_tier",
    description="Risk tier of a work item; safety-critical: in active mode the model may raise but never lower "
                "the rule twin's tier.",
    rule_twin=risk_rule,
    safety_critical=True,
    compare_strictness=compare_risk,
    override_of=_risk_override,
    model_judge=ModelJudge(
        questions=(
            ClosedQuestion("touches_auth", "Does the change affect authentication, authorization, sessions or permissions?"),
            ClosedQuestion("touches_payment", "Does the change affect payments, billing, invoicing or money movement?"),
            ClosedQuestion("touches_secrets", "Does the change handle secrets, credentials, keys or encryption?"),
            ClosedQuestion("touches_pii", "Does the change read, store or expose personal data (PII)?"),
            ClosedQuestion("data_migration", "Does the change include a schema or data migration/backfill?"),
            ClosedQuestion("production_data_impact", "Can the change directly modify production data?"),
            ClosedQuestion("compliance_scope", "Is the change in a regulated/compliance scope (PCI, HIPAA, SOX ...)?"),
            ClosedQuestion("cross_module", "Does the change span more than one module/service?"),
            ClosedQuestion("docs_only", "Is the change documentation-only?"),
            ClosedQuestion("blast_radius", "Blast radius if it goes wrong (1 = one developer, 5 = all customers).",
                           "scale", min=1, max=5),
        ),
        context=lambda s: render_data("work item", {"title": s.title, "description": s.description,
                                                    "touched_paths": list(s.touched_paths), "flags": s.flags}),
        aggregate=_risk_aggregate,
    ),
)


# ====================================================================================== model_tier
SizeEstimate = Literal["xs", "s", "m", "l", "xl"]
REASONING_ROLES = frozenset({AgentRole.ARCHITECT, AgentRole.SECURITY, AgentRole.VERIFIER, AgentRole.PLANNER,
                             AgentRole.REVIEWER})
LIGHT_ROLES = frozenset({AgentRole.DOCS, AgentRole.RELEASE, AgentRole.ORCHESTRATOR})


@dataclass(frozen=True)
class ModelTierInput:
    role: AgentRole
    risk_tier: RiskTier
    estimated_size: SizeEstimate | int  # T-shirt size or estimated changed lines
    prior_failures: int = 0  # each failed attempt escalates one tier
    ambiguity: float | None = None


def size_of(s: SizeEstimate | int) -> SizeEstimate:
    if isinstance(s, str):
        return s
    if s <= 10:
        return "xs"
    if s <= 50:
        return "s"
    if s <= 300:
        return "m"
    if s <= 1000:
        return "l"
    return "xl"


def _mt_max(a: ModelTier, b: ModelTier) -> ModelTier:
    return a if MODEL_TIER_ORDER.index(a) >= MODEL_TIER_ORDER.index(b) else b


def _mt_up(t: ModelTier, n: int = 1) -> ModelTier:
    return MODEL_TIER_ORDER[min(len(MODEL_TIER_ORDER) - 1, MODEL_TIER_ORDER.index(t) + n)]


def _model_tier_policy(start: ModelTier, start_reasons: Sequence[str], i: ModelTierInput) -> Outcome[ModelTier]:
    """Floors and escalation shared by rule twin and model aggregation (code decides)."""
    tier = start
    reasons = list(start_reasons)

    def floor(t: ModelTier, why: str) -> None:
        nonlocal tier
        if MODEL_TIER_ORDER.index(t) > MODEL_TIER_ORDER.index(tier):
            tier = t
            reasons.append(f"{why} ⇒ ≥{t.value}")

    if at_least(i.risk_tier, RiskTier.T3):
        floor(ModelTier.BALANCED if i.role in LIGHT_ROLES else ModelTier.FRONTIER, f"risk {i.risk_tier.value}")
    elif i.risk_tier is RiskTier.T2:
        floor(ModelTier.BALANCED, "risk T2")
    failures = max(0, i.prior_failures)
    if failures:
        before = tier
        tier = _mt_up(tier, failures)
        if tier is not before:
            reasons.append(f"escalated after {failures} failure(s): {before.value} → {tier.value}")
    return Outcome(tier, tuple(reasons))


def model_tier_rule(i: ModelTierInput) -> Outcome[ModelTier]:
    tier = ModelTier.FAST if i.role in LIGHT_ROLES else ModelTier.BALANCED if i.role in REASONING_ROLES else ModelTier.FAST
    reasons = [f"role {i.role.value} ⇒ {tier.value}"]
    size = size_of(i.estimated_size)
    if size == "l":
        tier = _mt_max(tier, ModelTier.BALANCED)
        reasons.append("large change ⇒ ≥balanced")
    if size == "xl":
        tier = _mt_up(_mt_max(tier, ModelTier.BALANCED))
        reasons.append("very large change ⇒ +1")
    if size == "m" and i.role not in LIGHT_ROLES:
        tier = _mt_max(tier, ModelTier.BALANCED)
        reasons.append("medium change ⇒ ≥balanced")
    if (i.ambiguity or 0.0) > 0.5:
        tier = _mt_up(tier)
        reasons.append(f"ambiguity {i.ambiguity} > 0.5 ⇒ +1")
    return _model_tier_policy(tier, reasons, i)


def _model_tier_aggregate(a: Answers, i: ModelTierInput) -> Outcome[ModelTier]:
    t = ModelTier.BALANCED
    reasons: list[str] = []
    if a["mechanical_change"] and not a["requires_deep_reasoning"] and not a["novel_design"]:
        t = ModelTier.FAST
        reasons.append("model: mechanical ⇒ fast")
    if a["cross_cutting"]:
        t = _mt_max(t, ModelTier.BALANCED)
        reasons.append("model: cross-cutting ⇒ ≥balanced")
    if a["requires_deep_reasoning"] or a["novel_design"]:
        t = ModelTier.FRONTIER
        reasons.append("model: deep reasoning / novel design ⇒ frontier")
    if not reasons:
        reasons.append("model: default ⇒ balanced")
    return _model_tier_policy(t, reasons, i)


MODEL_TIER_POINT: JudgmentPoint[ModelTierInput, ModelTier] = JudgmentPoint(
    id="model_tier",
    description="Model tier for an agent run: avoid expensive models for chores, escalate after failures.",
    rule_twin=model_tier_rule,
    model_judge=ModelJudge(
        questions=(
            ClosedQuestion("requires_deep_reasoning", "Does the task require multi-step reasoning across many files or concepts?"),
            ClosedQuestion("novel_design", "Does the task require designing something new rather than following an existing pattern?"),
            ClosedQuestion("mechanical_change", "Is the task a mechanical change (rename, formatting, config bump, boilerplate)?"),
            ClosedQuestion("cross_cutting", "Does the task touch cross-cutting concerns (concurrency, security, data consistency)?"),
        ),
        context=lambda i: render_data("task", {"role": i.role, "risk_tier": i.risk_tier,
                                               "size": size_of(i.estimated_size), "ambiguity": i.ambiguity}),
        aggregate=_model_tier_aggregate,
    ),
)


# ====================================================================================== needs_human
@dataclass(frozen=True)
class NeedsHumanInput:
    risk_tier: RiskTier
    autonomy: Autonomy
    side_effect_class: SideEffect
    ambiguity_score: float | None = None
    policy_verdict: PolicyVerdict | None = None
    repair_loops_used: int = 0
    open_blocking_questions: int = 0


def needs_human_rule(i: NeedsHumanInput) -> Outcome[bool]:
    reasons: list[str] = []
    profile = TIER_PROFILES[i.risk_tier]
    if at_least(i.side_effect_class, SideEffect.SE3):
        two = " (2-person rule)" if i.side_effect_class is SideEffect.SE4 else ""
        reasons.append(f"{i.side_effect_class.value} requires human approval{two}")
    if default_side_effect_verdict(i.side_effect_class, i.autonomy) == "deny":
        reasons.append(f"{i.side_effect_class.value} not permitted at autonomy {i.autonomy.value}")
    if i.policy_verdict == "ask":
        reasons.append("policy requested approval")
    if i.policy_verdict == "deny":
        reasons.append("policy denied the action; escalate")
    if i.ambiguity_score is not None and i.ambiguity_score > profile.ambiguity_threshold:
        reasons.append(f"ambiguity {i.ambiguity_score} > {profile.ambiguity_threshold} for {i.risk_tier.value}")
    if i.open_blocking_questions > 0:
        reasons.append(f"{i.open_blocking_questions} blocking open question(s)")
    if i.repair_loops_used >= profile.repair_loops:
        reasons.append(f"repair loops exhausted ({i.repair_loops_used}/{profile.repair_loops})")
    return Outcome(True, tuple(reasons)) if reasons else Outcome(False, ("no escalation trigger",))


def _needs_human_aggregate(a: Answers, i: NeedsHumanInput) -> Outcome[bool]:
    reasons = [f"model: {k}" for k, v in a.items() if v is True]
    hard = needs_human_rule(i)  # code still applies the hard triggers — the model can only add escalations
    if hard.decision:
        reasons.extend(f"rule: {r}" for r in hard.reasons)
    return Outcome(True, tuple(reasons)) if reasons else Outcome(False, ("model: no escalation trigger",))


NEEDS_HUMAN_POINT: JudgmentPoint[NeedsHumanInput, bool] = JudgmentPoint(
    id="needs_human",
    description="Whether a human must be pulled in now; safety-critical: the model can add escalations but never "
                "remove a rule escalation.",
    rule_twin=needs_human_rule,
    safety_critical=True,
    compare_strictness=lambda a, b: int(a) - int(b),
    model_judge=ModelJudge(
        questions=(
            ClosedQuestion("requirement_ambiguous", "Is the requirement ambiguous enough that reasonable engineers would build different things?"),
            ClosedQuestion("agent_stuck", "Is the agent repeating failed approaches without progress?"),
            ClosedQuestion("irreversible_action", "Is the next action irreversible or customer-visible?"),
            ClosedQuestion("stakeholder_judgment", "Does the decision need business/stakeholder judgment rather than engineering?"),
        ),
        context=lambda i: render_data("situation", i),
        aggregate=_needs_human_aggregate,
    ),
)


# ====================================================================================== ambiguity_threshold
@dataclass(frozen=True)
class AmbiguityThresholdInput:
    risk_tier: RiskTier
    project_threshold: float | None = None  # a project may only TIGHTEN the tier threshold
    external_facing: bool = False
    multi_team: bool = False
    request_text: str = ""


_MIN_THRESHOLD = 0.05


def ambiguity_threshold_rule(i: AmbiguityThresholdInput) -> Outcome[float]:
    base = TIER_PROFILES[i.risk_tier].ambiguity_threshold
    reasons = [f"tier {i.risk_tier.value} threshold {base}"]
    t = base
    if i.project_threshold is not None and i.project_threshold < t:
        t = i.project_threshold
        reasons.append(f"project threshold {i.project_threshold} (tighter)")
    if i.external_facing:
        t -= 0.05
        reasons.append("external-facing ⇒ -0.05")
    if i.multi_team:
        t -= 0.05
        reasons.append("multiple teams/agents ⇒ -0.05")
    t = round(max(_MIN_THRESHOLD, t), 4)
    return Outcome(t, tuple(reasons))


def _ambiguity_threshold_aggregate(a: Answers, i: AmbiguityThresholdInput) -> Outcome[float]:
    rule = ambiguity_threshold_rule(i)
    t = rule.decision
    reasons = list(rule.reasons)
    for q, label in (("novel_domain", "novel domain"), ("many_stakeholders", "many stakeholders"),
                     ("irreversible_outcome", "irreversible outcome"), ("regulatory_language", "regulatory language")):
        if a[q]:
            t -= 0.05
            reasons.append(f"model: {label} ⇒ -0.05")
    return Outcome(round(max(_MIN_THRESHOLD, t), 4), tuple(reasons))


AMBIGUITY_THRESHOLD_POINT: JudgmentPoint[AmbiguityThresholdInput, float] = JudgmentPoint(
    id="ambiguity_threshold",
    description="Max acceptable ambiguity before a spec may be drafted; safety-critical: a lower threshold is "
                "stricter, so the model may only tighten it.",
    rule_twin=ambiguity_threshold_rule,
    safety_critical=True,
    # a is stricter than b when a is LOWER
    compare_strictness=lambda a, b: (b > a + 1e-9) - (a > b + 1e-9),
    equals=lambda a, b: abs(a - b) < 1e-9,
    model_judge=ModelJudge(
        questions=(
            ClosedQuestion("novel_domain", "Is the request in a domain new to this product (no existing similar feature)?"),
            ClosedQuestion("many_stakeholders", "Does the request involve several stakeholder groups with possibly different needs?"),
            ClosedQuestion("irreversible_outcome", "Would building the wrong thing cause irreversible or customer-visible harm?"),
            ClosedQuestion("regulatory_language", "Does the request mention regulatory, legal or contractual obligations?"),
        ),
        context=lambda i: render_data("request", {"risk_tier": i.risk_tier, "text": i.request_text}),
        aggregate=_ambiguity_threshold_aggregate,
    ),
)


# ====================================================================================== intent
Intent = Literal["status_query", "create_work", "change_work", "steer_agent", "approval", "knowledge_question", "other"]
INTENTS: tuple[Intent, ...] = ("status_query", "create_work", "change_work", "steer_agent", "approval",
                               "knowledge_question", "other")
WorkItemKind = Literal["feature", "bug", "refactor", "chore", "spike", "incident"]  # platform work.work_items.kind


@dataclass(frozen=True)
class IntentInput:
    text: str
    has_active_run: bool = False  # the requester is looking at a running agent / graph (steering is plausible)


_I = re.IGNORECASE
_APPROVAL = re.compile(r"^\s*(?:approve[ds]?|lgtm|looks good(?: to me)?|ship it|sign(?:ed)?[- ]off|go ahead|reject(?:ed)?"
                       r"|denied|deny|i approve|i reject)\b|\b(?:approve|reject)\s+(?:the\s+|this\s+)?(?:plan|spec|pr|"
                       r"pull request|change|release|deployment|merge|request)\b", _I)
_STEER = re.compile(r"^\s*(?:stop|pause|resume|cancel|abort|retry|continue|halt)\b(?!\s+(?:supporting|using|showing))"
                    r"|\b(?:the\s+)?(?:agent|bot|run|builder|developer agent)\s+(?:should|must|needs to)\b"
                    r"|\b(?:tell|ask|make)\s+the\s+(?:agent|bot)\b|\b(?:focus on|instead use|use .{1,40} instead)\b", _I)
_STATUS = re.compile(r"\b(?:status|progress|eta|how far along|where are we|what(?:'s| is) the state|is (?:it|this|that|"
                     r"[\w-]+-\d+) (?:done|finished|merged|deployed|ready)|when will .{1,60} (?:be )?(?:done|ready|"
                     r"shipped|released)|what happened (?:to|with)|any update)\b", _I)
_QUESTION_START = re.compile(r"^\s*(?:how|what|why|where|which|who|when|does|do|is|are|can|could|should|explain|"
                             r"describe|tell me)\b", _I)
_CHANGE = re.compile(r"\b(?:fix(?:es|ed)?|bug|broken|regression|crash(?:es)?|error|fail(?:s|ing)?|change|update|modify|"
                     r"refactor|rename|remove|delete|deprecate|clean ?up|migrate|upgrade|bump|replace|rewrite|"
                     r"improve|optimi[sz]e|speed up|slow|incident|outage)\b", _I)
_CREATE = re.compile(r"\b(?:add|create|build|implement|introduce|new|support|enable|allow|let (?:users|customers|admins)|"
                     r"we need|i (?:want|need)|should be able to|feature|integrate|integration with)\b", _I)
_IMPERATIVE_WORK = re.compile(r"^\s*(?:can|could|would) you\s+(?:please\s+)?(?:add|create|build|implement|fix|change|"
                              r"update|remove|refactor|rename|migrate|upgrade)\b", _I)
_KIND_RULES: tuple[tuple[WorkItemKind, re.Pattern[str]], ...] = (
    ("incident", re.compile(r"\b(?:incident|outage|(?:prod(?:uction)?|site|service) (?:is )?down|sev ?[0-3]|p[01])\b", _I)),
    ("bug", re.compile(r"\b(?:bug|fix(?:es|ed)?|broken|regression|crash(?:es)?|error|fail(?:s|ing|ure)?|wrong|"
                       r"doesn'?t work|not working)\b", _I)),
    ("refactor", re.compile(r"\b(?:refactor|clean ?up|rename|restructure|extract|simplify|tech(?:nical)? debt)\b", _I)),
    ("chore", re.compile(r"\b(?:bump|upgrade|update (?:the )?dependenc(?:y|ies)|config(?:uration)?|ci|lint|"
                         r"housekeeping|chore)\b", _I)),
    ("spike", re.compile(r"\b(?:spike|investigate|research|prototype|evaluate|proof of concept|poc)\b", _I)),
)


def kind_for(intent: Intent, text: str) -> WorkItemKind | None:
    """Work-item kind implied by an intent (None ⇒ the request is not new/changed work)."""
    if intent not in ("create_work", "change_work"):
        return None
    for kind, rx in _KIND_RULES:
        if rx.search(text):
            return kind
    return "feature"


def intent_rule(i: IntentInput) -> Outcome[Intent]:
    text = i.text.strip()
    if not text:
        return Outcome("other", ("empty request",))
    if _APPROVAL.search(text):
        return Outcome("approval", ("approval / rejection wording",))
    if _STEER.search(text) and (i.has_active_run or re.search(r"\b(?:agent|bot|run)\b", text, _I)):
        return Outcome("steer_agent", ("directive addressed to a running agent",))
    if _STATUS.search(text):
        return Outcome("status_query", ("asks about status / progress",))
    question = text.endswith("?") or bool(_QUESTION_START.search(text))
    imperative = bool(_IMPERATIVE_WORK.search(text))
    if question and not imperative:
        return Outcome("knowledge_question", ("question without a work request",))
    change, create = bool(_CHANGE.search(text)), bool(_CREATE.search(text))
    if change and (not create or re.match(r"^\s*(?:can you\s+|please\s+)?(?:fix|change|update|modify|refactor|"
                                          r"rename|remove|delete|migrate|upgrade|bump|replace|rewrite|improve)\b",
                                          text, _I) or _KIND_RULES[1][1].search(text)):
        return Outcome("change_work", ("change / fix wording",))
    if create:
        return Outcome("create_work", ("new capability wording",))
    if change:
        return Outcome("change_work", ("change wording",))
    return Outcome("other", ("no intent pattern matched",))


def _intent_aggregate(a: Answers, i: IntentInput) -> Outcome[Intent]:
    intent = str(a["intent"])
    if intent not in INTENTS:  # unreachable: validate_answers enforces the enum
        return Outcome("other", ("model: invalid intent",))
    reasons = [f"model: intent {intent}"]
    if a["mentions_existing_item"] and intent == "create_work":
        intent = "change_work"
        reasons.append("model: refers to an existing item ⇒ change_work")
    return Outcome(intent, tuple(reasons))  # type: ignore[arg-type]


INTENT_POINT: JudgmentPoint[IntentInput, Intent] = JudgmentPoint(
    id="intent",
    description="Intent of a free-text request (intake routing; pre-fills the work item kind). Not safety-critical: "
                "the intent only routes and pre-fills — it never grants permissions or skips approvals.",
    rule_twin=intent_rule,
    model_judge=ModelJudge(
        questions=(
            ClosedQuestion("intent", "What does the requester want? status_query = ask about progress of existing work; "
                                     "create_work = new capability; change_work = fix/modify existing behaviour; "
                                     "steer_agent = direct a running agent; approval = approve/reject something; "
                                     "knowledge_question = ask how something works; other = none of these.",
                           "enum", options=INTENTS),
            ClosedQuestion("mentions_existing_item", "Does the request refer to an existing work item, feature or bug?"),
        ),
        context=lambda i: render_data("request", {"text": i.text, "has_active_run": i.has_active_run}),
        aggregate=_intent_aggregate,
    ),
)


def default_plane(plane: DecisionPlane | None = None) -> DecisionPlane:
    """A DecisionPlane with all points registered (modes default to 'off' unless configured)."""
    p = plane or DecisionPlane()
    have = set(p.points())
    if RISK_TIER_POINT.id not in have:
        p.register(RISK_TIER_POINT)
    if MODEL_TIER_POINT.id not in have:
        p.register(MODEL_TIER_POINT)
    if NEEDS_HUMAN_POINT.id not in have:
        p.register(NEEDS_HUMAN_POINT)
    if AMBIGUITY_THRESHOLD_POINT.id not in have:
        p.register(AMBIGUITY_THRESHOLD_POINT)
    if INTENT_POINT.id not in have:
        p.register(INTENT_POINT)
    return p
