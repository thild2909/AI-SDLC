"""Budgeting + compression with a FIDELITY LEDGER (DD4): every truncate / summarize / drop is recorded with its source
ref and reason. Required items are never compressed or dropped — if they cannot fit, assembly fails with
ContextBudgetError (BUDGET_EXHAUSTED → escalation), never silently."""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field

from msn_ai.core.vocabulary import Trust

from .profiles import SLOT_PRIORITY, SLOTS, SlotName
from .tokens import TokenEstimator
from .trust import frame
from .types import FidelityEntry, Framing, Transform


class ContextError(Exception):
    def __init__(self, code: str, message: str, hint: str | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.hint = hint


class ContextBudgetError(ContextError):
    def __init__(self, message: str, *, slot: SlotName | None, source_refs: list[str], needed: int,
                 available: int) -> None:
        super().__init__("BUDGET_EXHAUSTED", message, "Raise the token budget, switch to a larger context profile, or "
                                                      "split the task; required context is never dropped.")
        self.slot = slot
        self.source_refs = source_refs
        self.needed = needed
        self.available = available


@dataclass
class Candidate:
    source_ref: str
    slot: SlotName
    body: str
    trust: Trust
    framing: Framing
    version: str | None
    required: bool
    score: float
    order: int
    truncatable: bool
    language: str | None = None
    summary: str | None = None
    note: str | None = None
    transform: Transform | None = None
    memory_id: str | None = None
    #: context-inspection metadata: template source, original score, reason, freshness inputs
    source: str = "other"
    why: str = ""
    base_score: float | None = None
    domain: str | None = None
    valid_from: str | None = None
    status: str | None = None
    turn: int | None = None
    #: knowledge-base / SDLC-domain tags of the item (context inspection: which KB fed this context)
    kb: str | None = None
    sdlc_domain: str | None = None


@dataclass
class Placed:
    cand: Candidate
    body: str
    tokens: int
    transform: Transform | None


@dataclass
class FillResult:
    placed: list[Placed] = field(default_factory=list)
    used: int = 0
    dropped: int = 0
    truncated: int = 0


class Coster:
    """Token cost of a framed item = framing overhead (cached) + body."""

    def __init__(self, est: TokenEstimator, nonce: str) -> None:
        self.est = est
        self.nonce = nonce
        self._overhead: dict[tuple[str, ...], int] = {}

    def cost(self, c: Candidate, body: str) -> int:
        key = (c.framing, c.slot, c.source_ref, c.version or "", c.note or "")
        oh = self._overhead.get(key)
        if oh is None:
            oh = self.est.estimate(frame(slot=c.slot, source_ref=c.source_ref, version=c.version, trust=c.trust,
                                         framing=c.framing, body="", nonce=self.nonce, note=c.note))
            self._overhead[key] = oh
        return oh + self.est.estimate(body, c.language)


def allocate(available: int, shares: dict[SlotName, float], demand: dict[SlotName, int],
             required: dict[SlotName, int], priority: tuple[SlotName, ...] = SLOT_PRIORITY) -> dict[SlotName, int]:
    """Allocate `available` tokens across slots:
    1. base = share × available, never below the slot's required tokens and never above its demand;
    2. if over-committed, shrink lowest-priority slots (down to their required floor);
    3. hand surplus to slots with unmet demand in priority order."""
    req_total = sum(required[s] for s in SLOTS)
    if req_total > available:
        raise ContextBudgetError(f"required context needs {req_total} tokens but only {available} are available after "
                                 "the response reserve", slot=None, source_refs=[], needed=req_total,
                                 available=available)
    share_sum = sum(max(0.0, shares.get(s, 0.0)) for s in SLOTS) or 1.0
    alloc: dict[SlotName, int] = {}
    for s in SLOTS:
        base = int((max(0.0, shares.get(s, 0.0)) / share_sum) * available)
        alloc[s] = max(required[s], min(base, demand[s]))
    over = sum(alloc.values()) - available
    for s in reversed(priority):
        if over <= 0:
            break
        cut = min(over, alloc[s] - required[s])
        alloc[s] -= cut
        over -= cut
    surplus = available - sum(alloc.values())
    for s in priority:
        if surplus <= 0:
            break
        give = min(max(0, demand[s] - alloc[s]), surplus)
        alloc[s] += give
        surplus -= give
    return alloc


def _fill_key(c: Candidate) -> tuple[int, float, int, str]:
    return (-int(c.required), -c.score, c.order, c.source_ref)


def _bsearch(lo: int, hi: int, ok: Callable[[int], bool]) -> int:
    """Largest value in [lo, hi] satisfying the monotone predicate (lo assumed to satisfy it)."""
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if ok(mid):
            lo = mid
        else:
            hi = mid - 1
    return lo


def truncate_to_fit(c: Candidate, limit: int, coster: Coster) -> str | None:
    """Head-truncate on line boundaries (char boundary for a single long line) to fit `limit` tokens, with an explicit
    marker pointing at the full content."""
    lines = c.body.split("\n")

    def marker(kept: str) -> str:
        return f"\n… [truncated: kept {kept}; full content at {c.source_ref}]"

    def with_lines(k: int) -> str:
        return "\n".join(lines[:k]) + marker(f"lines 1-{k} of {len(lines)}")

    if len(lines) > 1 and coster.cost(c, with_lines(1)) <= limit:
        k = _bsearch(1, len(lines) - 1, lambda m: coster.cost(c, with_lines(m)) <= limit)
        return with_lines(k)
    text = c.body

    def with_chars(n: int) -> str:
        return text[:n] + marker(f"{n} of {len(text)} chars")

    if len(text) < 2 or coster.cost(c, with_chars(1)) > limit:
        return None
    n = _bsearch(1, len(text) - 1, lambda m: coster.cost(c, with_chars(m)) <= limit)
    return with_chars(n)


#: (candidate, tokens left) → (summarized body or None, ledger detail). Optional LLM summarization step tried before
#: truncation for over-budget items (msn_ai.context.summarize); None body ⇒ deterministic truncation fallback.
SummarizeFn = Callable[[Candidate, int], tuple[str | None, str]]


def fill_slot(slot: SlotName, cands: list[Candidate], budget: int, coster: Coster, min_truncate: int,
              ledger: list[FidelityEntry], summarize: SummarizeFn | None = None) -> FillResult:
    res = FillResult()
    remaining = budget
    for c in sorted(cands, key=_fill_key):
        t = coster.cost(c, c.body)
        if t <= remaining:
            res.placed.append(Placed(c, c.body, t, c.transform))
            remaining -= t
            continue
        if c.required:
            raise ContextBudgetError(f"required item {c.source_ref} ({t} tokens) does not fit slot '{slot}' "
                                     f"({remaining} left)", slot=slot, source_refs=[c.source_ref], needed=t,
                                     available=remaining)
        fallback: str | None = None
        if summarize is not None and c.truncatable and remaining >= min_truncate:
            body_s, detail = summarize(c, remaining)
            if body_s is not None:
                st = coster.cost(c, body_s)
                if st <= remaining:
                    res.placed.append(Placed(c, body_s, st, "summarized"))
                    remaining -= st
                    ledger.append(FidelityEntry(op="summarize", slot=slot, source_refs=[c.source_ref],
                                                reason="over_budget", tokens_before=t, tokens_after=st, detail=detail))
                    continue
                detail = f"{detail}: summary still over budget ({st} > {remaining})"
            fallback = detail or None
        if c.truncatable and remaining >= min_truncate:
            body = truncate_to_fit(c, remaining, coster)
            if body is not None:
                nt = coster.cost(c, body)
                res.placed.append(Placed(c, body, nt, "truncated"))
                remaining -= nt
                res.truncated += 1
                ledger.append(FidelityEntry(op="truncate", slot=slot, source_refs=[c.source_ref], reason="over_budget",
                                            tokens_before=t, tokens_after=nt,
                                            detail=f"fallback after {fallback}" if fallback else None))
                continue
        if c.summary:
            body = f"[summary of {c.source_ref}] {c.summary}"
            st = coster.cost(c, body)
            if st <= remaining:
                res.placed.append(Placed(c, body, st, "summarized"))
                remaining -= st
                ledger.append(FidelityEntry(op="summarize", slot=slot, source_refs=[c.source_ref], reason="over_budget",
                                            tokens_before=t, tokens_after=st))
                continue
        res.dropped += 1
        ledger.append(FidelityEntry(op="drop", slot=slot, source_refs=[c.source_ref], reason="over_budget",
                                    tokens_before=t, tokens_after=0))
    res.used = budget - remaining
    return res
