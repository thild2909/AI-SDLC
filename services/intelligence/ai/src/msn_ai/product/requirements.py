"""Typed requirements + contradiction detection (SDLC stage 1 "Requirement Analysis").

A spec carries, next to goal / EARS behaviours / business rules / acceptance criteria, a typed requirement list:
  BR-n  business requirement — the outcome the business wants (from the goal and success-metric constraints)
  FR-n  functional requirement — what the system does (one per EARS behaviour, else per acceptance criterion)
  NFR-n non-functional requirement — quality attributes (performance, security, availability, accessibility, …)
Business rules stay in `rules`. Model drafts may propose requirements; code completes and re-numbers them so every
spec has them (deterministic, idempotent).

Contradictions between statements (two numbers for the same quantity of the same subject, or SHALL vs SHALL NOT of
the same action) become open questions — blocking from T2 (G1 then waits for the answer), assumptions below.
"""
from __future__ import annotations

import re
from collections.abc import Sequence
from itertools import combinations

from msn_ai.core.vocabulary import RiskTier, at_least

from .models import OpenQuestion, Requirement, SpecDraft
from .text import strip_ref_prefix

NFR_WORDS = re.compile(
    r"\b(latency|p9[59]|performance|throughput|within \d+\s*(?:ms|milliseconds?|seconds?|s)\b|response time|"
    r"availability|uptime|sla|scal\w+|concurrent|security|secure|encrypt\w*|gdpr|pii|privacy|audit\w*|"
    r"accessib\w+|wcag|a11y|reliab\w+|durab\w+|backup|recover\w*|rto|rpo|observab\w+|logging|monitor\w*|"
    r"localiz\w+|i18n|compatib\w+|usabil\w+|maintainab\w+|hiệu năng|bảo mật|khả dụng)\b", re.IGNORECASE)
_QUANTITY = re.compile(r"(\d+(?:\.\d+)?)\s*(ms|milliseconds?|seconds?|secs?|minutes?|mins?|hours?|days?|weeks?|%|percent|"
                       r"characters?|chars?|attempts?|times|requests?|users?|mb|gb|kb|items?|phút|giờ|ngày|giây)\b", re.IGNORECASE)
_UNIT = {"millisecond": "ms", "milliseconds": "ms", "second": "s", "seconds": "s", "sec": "s", "secs": "s", "giây": "s",
         "minute": "min", "minutes": "min", "mins": "min", "phút": "min", "hour": "h", "hours": "h", "giờ": "h",
         "day": "d", "days": "d", "ngày": "d", "week": "w", "weeks": "w", "percent": "%", "character": "char",
         "characters": "char", "chars": "char", "attempt": "attempt", "attempts": "attempt", "request": "req",
         "requests": "req", "user": "user", "users": "user", "item": "item", "items": "item"}
_NEG = re.compile(r"\b(shall|must|should|will)\s+not\b|\b(shall|must|will)n't\b|\bnever\b|\bkhông được\b", re.IGNORECASE)
_POS = re.compile(r"\b(shall|must|should|will)\b", re.IGNORECASE)
_WORD = re.compile(r"[a-zà-ỹ0-9]+", re.IGNORECASE)
_STOP = frozenset("a an the and or of to in on for with by at from as is are be it this that when while if where then "
                  "shall should must will can may not never system user users given after before within least most "
                  "than more less every each any all its their".split())


def _words(text: str) -> set[str]:
    return {w.lower() for w in _WORD.findall(text) if w.lower() not in _STOP and not w.isdigit() and len(w) > 2}


def _quantities(text: str) -> dict[str, float]:
    out: dict[str, float] = {}
    for m in _QUANTITY.finditer(text):
        unit = m.group(2).lower()
        out.setdefault(_UNIT.get(unit, unit), float(m.group(1)))
    return out


def _statements(spec: SpecDraft) -> list[tuple[str, str]]:
    return ([(a.ac_id, a.statement) for a in spec.acceptance] + [(b.id, b.ears) for b in spec.behaviours]
            + [(f"rule {i}", r) for i, r in enumerate(spec.rules, start=1)]
            + [(f"constraint {i}", c) for i, c in enumerate(spec.constraints, start=1) if not is_replan_note(c)])


def contradictions(spec: SpecDraft) -> list[str]:
    """Pairs of statements that cannot both hold: the same quantity (unit) with different values for the same subject
    (≥2 shared content words, e.g. "reset link expires after 30 minutes" vs "… after 60 minutes"), or the same action
    required and forbidden ("SHALL send an email" vs "SHALL NOT send an email")."""
    found: list[str] = []
    stmts = _statements(spec)
    for (ida, a), (idb, b) in combinations(stmts, 2):
        shared = _words(a) & _words(b)
        qa, qb = _quantities(a), _quantities(b)
        clash = sorted(u for u in set(qa) & set(qb) if qa[u] != qb[u])
        if clash and len(shared) >= 2:
            u = clash[0]
            found.append(f"{ida} and {idb} contradict: {qa[u]:g} vs {qb[u]:g} {u} for {', '.join(sorted(shared)[:4])}")
            continue
        na, nb = bool(_NEG.search(a)), bool(_NEG.search(b))
        if na != nb and _POS.search(a) and _POS.search(b):
            core_a, core_b = _words(_NEG.sub(" ", a)), _words(_NEG.sub(" ", b))
            if core_a and core_b and len(core_a & core_b) >= max(2, int(0.6 * min(len(core_a), len(core_b)))):
                found.append(f"{ida} and {idb} contradict: one requires what the other forbids ({', '.join(sorted(core_a & core_b)[:4])})")
    return found


#: label apply_discovery puts on success-metric constraints (machine marker; never shown in a requirement text)
SUCCESS_METRIC_LABEL = re.compile(r"^\s*success metric\s*:\s*", re.IGNORECASE)
#: re-planning notes the orchestrator appends to the spec constraints (activities.ReplanNotePrefix): never requirements
REPLAN_PREFIX = "REPLAN CONTEXT:"
#: an acceptance criterion is linked to a functional requirement only when at least this share of the smaller
#: content-word set overlaps (the AC the behaviour was built from scores ~1.0); at most MAX_AC_REFS links per FR
AC_LINK_MIN = 0.5
MAX_AC_REFS = 3


def is_replan_note(text: str) -> bool:
    return text.strip().upper().startswith(REPLAN_PREFIX)


def _overlap(a: str, b: str) -> float:
    wa, wb = _words(a), _words(b)
    if not wa or not wb:
        return 0.0
    return len(wa & wb) / min(len(wa), len(wb))


def linked_acceptance(text: str, spec: SpecDraft) -> list[str]:
    """The acceptance criteria a behaviour was genuinely derived from: content-word overlap with the AC's
    statement / When / Then ≥ AC_LINK_MIN, best first, at most MAX_AC_REFS (one shared word no longer links an FR to
    every AC of the spec)."""
    scored: list[tuple[float, int, str]] = []
    for i, a in enumerate(spec.acceptance):
        s = max(_overlap(text, a.statement), _overlap(text, f"{a.when} {a.then}"))
        if s >= AC_LINK_MIN:
            scored.append((s, -i, a.ac_id))
    return [ac for _s, _i, ac in sorted(scored, reverse=True)[:MAX_AC_REFS]]


def derive_requirements(spec: SpecDraft) -> list[Requirement]:
    """Complete the typed requirement list from the spec (model-proposed requirements are kept, then numbered).

    Texts are plain statements: leaked traceability prefixes ("AC-19 (B19, R11): ") and the "Success metric:" label are
    stripped, ids stay in `acceptance_refs` / `source`. BR-1 is the goal (no AC refs: the goal is served by all of
    them, listing every AC says nothing); success metrics are business outcomes (BR). FR refs link only the ACs a
    behaviour was derived from. An AC becomes an NFR only when it is genuinely non-functional (NFR_WORDS)."""
    have = [r.model_copy(update={"text": strip_ref_prefix(SUCCESS_METRIC_LABEL.sub("", r.text)) or r.text})
            for r in spec.requirements if not is_replan_note(r.text)]
    texts = {r.text.strip().lower() for r in have}
    out = list(have)

    def add(kind: str, text: str, refs: Sequence[str] = (), source: str = "") -> None:
        t = strip_ref_prefix(text)
        if t and t.lower() not in texts:
            texts.add(t.lower())
            out.append(Requirement(id="X-0", kind=kind, text=t, acceptance_refs=list(refs), source=source))  # type: ignore[arg-type]

    if not any(r.kind == "business" for r in out):
        add("business", spec.goal, [], "goal")
        for i, c in enumerate(spec.constraints, start=1):
            if SUCCESS_METRIC_LABEL.match(c):
                add("business", SUCCESS_METRIC_LABEL.sub("", c), [], f"constraint {i}")
    if not any(r.kind == "functional" for r in out):
        if spec.behaviours:
            for b in spec.behaviours:
                add("functional", b.ears, linked_acceptance(b.ears, spec), b.id)
        else:
            for a in spec.acceptance:
                add("functional", a.statement, [a.ac_id], a.ac_id)
    for i, c in enumerate(spec.constraints, start=1):
        if is_replan_note(c) or SUCCESS_METRIC_LABEL.match(c):
            continue
        if NFR_WORDS.search(c):
            add("non_functional", c, [], f"constraint {i}")
    for a in spec.acceptance:
        if NFR_WORDS.search(a.statement):
            add("non_functional", a.statement, [a.ac_id], a.ac_id)
    prefix = {"business": "BR", "functional": "FR", "non_functional": "NFR"}
    counters: dict[str, int] = {}
    numbered: list[Requirement] = []
    for r in out:
        counters[r.kind] = counters.get(r.kind, 0) + 1
        numbered.append(r.model_copy(update={"id": f"{prefix[r.kind]}-{counters[r.kind]}"}))
    return numbered


def apply_requirements(spec: SpecDraft, tier: RiskTier) -> SpecDraft:
    """Typed requirements + contradiction questions (blocking from T2), idempotent on an already-processed spec."""
    reqs = derive_requirements(spec)
    asked = {q.text for q in spec.open_questions}
    qs = list(spec.open_questions)
    n = max((int(q.id.split("-")[1]) for q in qs), default=0)
    for c in contradictions(spec):
        text = f"Contradiction: {c}. Which one is correct?"
        if text not in asked:
            n += 1
            qs.append(OpenQuestion(id=f"OQ-{n}", text=text, owner="product", blocking=at_least(tier, RiskTier.T2)))
    return spec.model_copy(update={"requirements": reqs, "open_questions": qs})
