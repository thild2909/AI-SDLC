"""Cold-context digest (AX13 cold-graph digest, docs/03 §11 "Compaction … giữ reference nguồn"): stale/old tool
results are merged into ONE digest entry that keeps every source ref (and evidence pointer); each merge is recorded in
the fidelity ledger."""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field

from msn_ai.memory.ids import hash_object

from .tokens import TokenEstimator
from .types import FidelityEntry, ToolResultInput

ToolResultSummarizer = Callable[[ToolResultInput], str]


def tool_source_ref(r: ToolResultInput) -> str:
    return f"tool://{r.call_id}"


def default_tool_summarizer(r: ToolResultInput) -> str:
    first = r.summary or next((ln.strip() for ln in r.output.split("\n") if ln.strip()), "(empty)")
    lines = len(r.output.split("\n")) if r.output else 0
    status = "error" if r.ok is False else "ok"
    short = first[:157] + "..." if len(first) > 160 else first
    ev = f"; full output {r.evidence_ref}" if r.evidence_ref else ""
    return f"{r.capability} [{status}] {short} ({lines} lines{ev})"


@dataclass(frozen=True)
class ColdDigest:
    source_ref: str
    text: str
    source_refs: list[str]


@dataclass
class DigestResult:
    hot: list[ToolResultInput]
    digest: ColdDigest | None
    ledger: list[FidelityEntry] = field(default_factory=list)


def digest_tool_results(results: list[ToolResultInput], *, current_turn: int, keep_recent: int, cold_after_turns: int,
                        estimator: TokenEstimator, summarizer: ToolResultSummarizer | None = None) -> DigestResult:
    """Keep the `keep_recent` most recent results at most `cold_after_turns` old; digest the rest (turn, call_id order)."""
    ordered = sorted(results, key=lambda r: (r.turn, r.call_id))
    warm = [r for r in ordered if current_turn - r.turn <= cold_after_turns]
    hot_ids = {id(r) for r in warm[max(0, len(warm) - keep_recent):]} if keep_recent > 0 else set()
    hot = [r for r in ordered if id(r) in hot_ids]
    cold = [r for r in ordered if id(r) not in hot_ids]
    if not cold:
        return DigestResult(hot=hot, digest=None)
    summarize = summarizer or default_tool_summarizer
    lines = [f"- turn {r.turn} · {tool_source_ref(r)} · {summarize(r)}" for r in cold]
    refs = [tool_source_ref(r) for r in cold]
    text = (f"Digest of {len(cold)} earlier tool result(s) (summaries; fetch the source ref for full output):\n"
            + "\n".join(lines))
    digest = ColdDigest(source_ref=f"digest://tools/{hash_object([[r.call_id, r.turn, r.output] for r in cold])[:16]}",
                        text=text, source_refs=refs)
    before = sum(estimator.estimate(r.output) for r in cold)
    ledger = [FidelityEntry(op="merge", slot="tools", source_refs=refs, reason="cold_tool_results",
                            tokens_before=before, tokens_after=estimator.estimate(text),
                            detail=f"merged into {digest.source_ref}")]
    return DigestResult(hot=hot, digest=digest, ledger=ledger)
