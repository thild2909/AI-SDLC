"""Fresh-session spec replay (Easy-Vibe EV5, gate G1).

An independent "fresh session" reconstructs intent from PART of the spec and code measures overlap with the rest:
- from goal + behaviours + rules it derives acceptance checks  → matched against the spec's ACs   (ac_recall)
- from goal + acceptance criteria it derives behaviours         → matched against the spec's EARS (behaviour_recall)
score = mean of both recalls (content-word containment ≥ MATCH). The reconstruction never sees the half it is
scored against, so a spec only scores high when its layers are mutually consistent and testable.
"""
from __future__ import annotations

from collections.abc import Sequence

from .models import EARS_RE, ReplayResult, SpecDraft
from .text import VAGUE, best_match

MATCH = 0.5


def ac_text(spec: SpecDraft) -> list[str]:
    return [f"given {a.given} when {a.when} then {a.then}" for a in spec.acceptance]


def rule_reconstruct_acs(spec: SpecDraft) -> list[str]:
    """Derive acceptance checks from EARS behaviours (WHEN x THE SYSTEM SHALL y ⇒ when x then y)."""
    out: list[str] = []
    for b in spec.behaviours:
        text = b.ears
        up = text.upper()
        if VAGUE.search(text):
            continue
        if " SHALL " not in up:  # readable form "When <condition>, <outcome>."
            head, sep, tail = text.partition(",")
            words = head.split(maxsplit=1)
            if sep and len(words) == 2 and words[0].upper() in ("WHEN", "WHILE", "IF", "WHERE") and tail.strip():
                out.append(f"when {words[1].strip()} then {tail.strip().rstrip('.')}")
            continue
        cut = up.index(" SHALL ")
        trig = text[:cut]
        for kw in ("WHEN ", "WHILE ", "IF ", "WHERE "):
            if trig.upper().startswith(kw):
                trig = trig[len(kw):]
        trig = trig[: trig.upper().rfind(" THE SYSTEM")] if " THE SYSTEM" in trig.upper() else trig
        out.append(f"when {trig.strip()} then {text[cut + 7:].strip()}")
    return out


def rule_reconstruct_behaviours(spec: SpecDraft) -> list[str]:
    """Derive behaviours from testable ACs only (vague or method-less ACs cannot be reconstructed)."""
    out: list[str] = []
    for a in spec.acceptance:
        if VAGUE.search(a.statement) or not a.verification_methods:
            continue
        out.append(f"WHEN {a.when} THE SYSTEM SHALL {a.then}")
    return out


def score_replay(spec: SpecDraft, reconstructed_acs: Sequence[str], reconstructed_behaviours: Sequence[str],
                 source: str = "rule") -> ReplayResult:
    gaps: list[str] = []
    acs = ac_text(spec)
    ac_hits = 0
    for a, txt in zip(spec.acceptance, acs, strict=True):
        s, _ = best_match(txt, reconstructed_acs)
        if s >= MATCH:
            ac_hits += 1
        else:
            gaps.append(f"{a.ac_id} cannot be reconstructed from the behaviours/rules (overlap {s:.2f})")
    ac_recall = ac_hits / len(acs) if acs else 0.0
    if not spec.behaviours:
        gaps.append("spec has no EARS behaviours; intent cannot be cross-checked")
    bh_hits = 0
    for b in spec.behaviours:
        if not EARS_RE.match(b.ears):
            gaps.append(f"{b.id} is not EARS")
            continue
        s, _ = best_match(b.ears, reconstructed_behaviours)
        if s >= MATCH:
            bh_hits += 1
        else:
            gaps.append(f"{b.id} is not implied by any acceptance criterion (overlap {s:.2f})")
    bh_recall = bh_hits / len(spec.behaviours) if spec.behaviours else 0.0
    for a in spec.acceptance:
        if VAGUE.search(a.statement):
            gaps.append(f"{a.ac_id} uses unmeasurable wording")
    score = round((ac_recall + bh_recall) / 2, 4)
    return ReplayResult(score=score, gaps=gaps, ac_recall=round(ac_recall, 4), behaviour_recall=round(bh_recall, 4),
                        source="model" if source == "model" else "rule")


def rule_replay(spec: SpecDraft) -> ReplayResult:
    return score_replay(spec, rule_reconstruct_acs(spec), rule_reconstruct_behaviours(spec))


def spec_without_acs(spec: SpecDraft) -> str:
    return "\n".join([f"Goal: {spec.goal}", *(f"Behaviour: {b.ears}" for b in spec.behaviours),
                      *(f"Rule: {r}" for r in spec.rules), *(f"Non-goal: {n}" for n in spec.non_goals),
                      *(f"Constraint: {c}" for c in spec.constraints)])


def spec_without_behaviours(spec: SpecDraft) -> str:
    return "\n".join([f"Goal: {spec.goal}", *(f"{a.ac_id}: {a.statement}" for a in spec.acceptance),
                      *(f"Non-goal: {n}" for n in spec.non_goals)])
