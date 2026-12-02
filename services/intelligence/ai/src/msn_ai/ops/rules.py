"""Deterministic baseline of the deployment triage agent (always runs; the model can refine it, never replace its
safety decisions).

Hypotheses come from: error-log signatures (resource / config / data / dependency / code), metric and canary /
telemetry regressions, and a ranking of the release's change sets against the failure text. Every supporting claim of a
rule hypothesis is an evidence text quoted verbatim with its citation, so it is grounded by construction (it still
goes through the groundedness check with everything else).

Action policy (`allowed_actions` + `rule_action`): what is *allowed* depends only on facts (trigger, rollback plan /
state, production); the rule picks one; the model may pick another allowed action only with grounded support.
"""
from __future__ import annotations

from dataclasses import dataclass

from msn_ai.core.evidence_text import content_terms

from .models import Action, Category, Hypothesis, SupportingClaim, TriageRequest
from .signals import TIER_WEIGHT, Signals, change_categories, terms_of

ENV_SIDE: frozenset[Category] = frozenset({"infrastructure", "dependency", "resource"})
_BASE: dict[Category, float] = {"resource": 0.6, "config": 0.55, "data": 0.55, "dependency": 0.5, "code_change": 0.5,
                                "performance": 0.45, "infrastructure": 0.4, "unknown": 0.2}
_TITLES: dict[Category, str] = {
    "resource": "Resource exhaustion (memory / disk / crash loop) after the deployment",
    "config": "Configuration or secret problem in the deployed release",
    "data": "Database migration or data/schema incompatibility",
    "dependency": "A downstream dependency is unreachable or failing",
    "code_change": "Code regression introduced by the release",
    "performance": "Performance regression (latency / error rate) introduced by the release",
    "infrastructure": "Infrastructure / environment problem independent of the release",
    "unknown": "Cause not determined from the available signals",
}
#: Which change categories can explain a log-signature category (resource exhaustion is usually caused by a config or
#: code change; an unreachable dependency by a dependency / config change).
EXPLAINS: dict[Category, frozenset[Category]] = {
    "resource": frozenset({"config", "code_change", "dependency"}), "config": frozenset({"config"}),
    "data": frozenset({"data"}), "dependency": frozenset({"dependency", "config"}),
    "code_change": frozenset({"code_change"}),
}
#: Fix-forward / pin a suspect only with at least this confidence.
SUSPECT_MIN = 0.5


def _claim(s: Signals, eid: str) -> SupportingClaim:
    return SupportingClaim(text=s.evidence[eid].text, citations=[eid])


@dataclass(frozen=True)
class RankedChange:
    evidence_id: str
    score: float
    overlap: int
    categories: frozenset[Category]


def rank_changes(s: Signals, failure_ids: list[str]) -> list[RankedChange]:
    """Changes ranked by term overlap with the failure evidence, then risk tier, then id (deterministic)."""
    words = terms_of(s.evidence[i].text for i in failure_ids if i in s.evidence)
    out: list[RankedChange] = []
    for cid, c in s.changes.items():
        own = content_terms(" ".join([c.title, c.diff_summary, *c.files]))
        ov = len(own & words)
        out.append(RankedChange(cid, ov + TIER_WEIGHT.get(c.risk_tier.upper(), 0) * 0.25, ov,
                                frozenset(change_categories(c))))
    out.sort(key=lambda r: (-r.score, r.evidence_id))
    return out


def _with_suspect(h: Hypothesis, s: Signals, rc: RankedChange) -> Hypothesis:
    c = s.changes[rc.evidence_id]
    h.claims.append(_claim(s, rc.evidence_id))
    h.suspected_change_ref, h.suspected_work_item_id = c.ref, c.work_item_id
    h.suspected_task_id, h.suspected_commit = c.task_id, c.head_commit
    return h


def rule_hypotheses(req: TriageRequest, s: Signals) -> list[Hypothesis]:
    hyps: list[Hypothesis] = []
    failure_ids = [*s.failed_verify, *s.error_log_ids, *(["reason"] if "reason" in s.evidence else [])]
    ranked = rank_changes(s, failure_ids)
    anchor = (s.failed_verify[:1] or (["reason"] if "reason" in s.evidence else []))

    # 1. error-log signatures
    for cat, ids in sorted(s.log_categories.items(), key=lambda kv: (-len(kv[1]), kv[0])):
        conf = _BASE[cat] + min(0.1, 0.03 * (len(ids) - 1))
        h = Hypothesis(title=_TITLES[cat], category=cat, confidence=0.0,
                       claims=[_claim(s, i) for i in [*ids[:3], *anchor]])
        match = next((r for r in ranked if r.categories & EXPLAINS.get(cat, frozenset({cat}))
                      and (cat != "code_change" or r.overlap > 0)), None)
        if match is not None:
            conf += 0.1
            _with_suspect(h, s, match)
        elif cat in ("dependency", "resource") and not s.changes:
            h.category = "infrastructure" if cat == "dependency" else cat
        h.confidence = round(min(0.85, conf), 2)
        hyps.append(h)

    # 2. latency / error-rate regressions (metrics, canary, telemetry)
    perf_verify = [i for i in s.failed_verify if i.split(":", 1)[1] in ("canary", "telemetry")]
    regressed = s.regressed_metrics
    if regressed or perf_verify:
        conf = _BASE["performance"] + (0.1 if regressed and perf_verify else 0.0)
        h = Hypothesis(title=_TITLES["performance"], category="performance", confidence=0.0,
                       claims=[_claim(s, i) for i in [*perf_verify[:2], *regressed[:3]]])
        top = ranked[0] if ranked else None
        if top is not None and (top.overlap > 0 or len(ranked) == 1):
            conf += 0.05
            _with_suspect(h, s, top)
        h.confidence = round(min(0.8, conf), 2)
        hyps.append(h)

    # 3. a code regression pinned to the best-matching change (failed smoke / health with change sets present)
    if ranked and (s.failed_verify or "reason" in s.evidence):
        top = ranked[0]
        conf = 0.35 + min(0.25, 0.05 * top.overlap) + (0.1 if len(ranked) == 1 else 0.0)
        if not any(h.suspected_change_ref == s.changes[top.evidence_id].ref and h.category == "code_change" for h in hyps):
            h = Hypothesis(title=f"Regression introduced by change {s.changes[top.evidence_id].ref}", category="code_change",
                           confidence=round(min(0.75, conf), 2), claims=[_claim(s, i) for i in anchor])
            hyps.append(_with_suspect(h, s, top))

    # 4. nothing to go on
    if not hyps:
        ids = [*s.failed_verify[:2], *(["reason"] if "reason" in s.evidence else [])] or list(s.evidence)[:1]
        hyps.append(Hypothesis(title=_TITLES["unknown"], category="unknown", confidence=_BASE["unknown"],
                               claims=[_claim(s, i) for i in ids]))
    for h in hyps:
        h.evidence_refs = list(dict.fromkeys(c for cl in h.claims for c in cl.citations))
        h.source = "rule"
    hyps.sort(key=lambda h: (-h.confidence, h.title))
    return hyps


# ------------------------------------------------------------------------------------------------ action policy
def allowed_actions(req: TriageRequest) -> list[Action]:
    if req.trigger == "rollback_failed":
        return ["escalate"]
    if req.trigger == "rollback_completed":
        return ["hold", "fix_forward", "escalate"]
    out: list[Action] = []
    if req.rollback.available and req.rollback.status not in ("running", "succeeded"):
        out.append("rollback")
    return [*out, "hold", "fix_forward", "escalate"]


def rule_action(req: TriageRequest, top: Hypothesis | None, allowed: list[Action]) -> tuple[Action, str]:
    conf = top.confidence if top else 0.0
    suspect = bool(top and top.suspected_change_ref and conf >= SUSPECT_MIN)
    if req.trigger == "rollback_failed":
        return "escalate", "the rollback itself failed: the environment needs a human now"
    if req.trigger == "rollback_completed":
        if suspect:
            return "fix_forward", f"rolled back; fix change {top.suspected_change_ref} and release again"  # type: ignore[union-attr]
        return "hold", "rolled back; hold further releases to this environment until the cause is understood"
    if top is not None and top.category in ENV_SIDE and not top.suspected_change_ref:
        if conf >= 0.35:
            return "hold", "the failure looks environment-side (no change in the release explains it): rolling back code would not help"
        return "escalate", "environment-side failure with weak evidence"
    if "rollback" in allowed and (req.production or not suspect):
        return "rollback", ("production verification failed and an executable rollback plan exists" if req.production
                            else "verification failed without a confidently identified change: restore the previous release")
    if suspect:
        return "fix_forward", f"no executable rollback (or non-production): fix change {top.suspected_change_ref}"  # type: ignore[union-attr]
    return "escalate", "no rollback available and no confident suspect"


#: How "strong" an action is — the model may only move to a stronger action with grounded support.
STRENGTH: dict[Action, int] = {"escalate": 0, "hold": 1, "fix_forward": 2, "rollback": 3}
