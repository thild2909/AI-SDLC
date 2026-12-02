"""Context profiles (EC8, docs/03 §11): lean | standard | deep — token budget per slot, as typed code.

Shares are fractions of the budget left after the response reserve; they are normalised, then unused budget is
redistributed to slots with unmet demand in priority order (budget.allocate).
"""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

ProfileName = Literal["lean", "standard", "deep"]
SlotName = Literal["policy", "role", "project", "skills", "rules", "references", "task", "code", "graph", "memory",
                   "tools", "knowledge"]

SLOTS: tuple[SlotName, ...] = ("policy", "role", "project", "skills", "rules", "references", "task", "code", "graph",
                               "memory", "tools", "knowledge")
#: stable, cacheable prefix (policy + role + project baseline + skill entries) — docs/03 §11 "Cache-aware"
STATIC_SLOTS: tuple[SlotName, ...] = ("policy", "role", "project", "skills")
#: dynamic part, ordered so the task contract & ACs sit last (closest to generation)
DYNAMIC_SLOTS: tuple[SlotName, ...] = ("rules", "references", "knowledge", "code", "graph", "memory", "tools", "task")
#: slots whose system/approved content is delivered as instructions; everything else is reference or data
#: (SDLC knowledge — the `knowledge` slot — is always reference: trusted facts, never instructions)
INSTRUCTION_SLOTS: frozenset[SlotName] = frozenset({"policy", "role", "skills", "rules", "references", "task"})
#: priority for receiving surplus budget (first = highest); reductions happen in reverse order
SLOT_PRIORITY: tuple[SlotName, ...] = ("task", "policy", "role", "rules", "code", "knowledge", "memory", "references",
                                       "graph", "tools", "skills", "project")


class ContextProfile(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    name: ProfileName
    shares: dict[SlotName, float]
    #: response reserve: max(reserve_share × budget, min(min_reserve_tokens, budget / 2))
    reserve_share: float = Field(ge=0, lt=1)
    min_reserve_tokens: int = Field(ge=0)
    graph_depth: int = Field(ge=1)
    max_graph_facts_per_seed: int = Field(ge=1)
    max_skill_references: int = Field(ge=0)
    #: skill entry hard cap (docs/03 §11 "skill entry ≤ 2k token")
    max_skill_entry_tokens: int = Field(ge=1)
    #: most recent tool results kept verbatim; older/colder ones are digested
    recent_tool_results: int = Field(ge=0)
    cold_after_turns: int = Field(ge=0)
    #: over-fetch factor when asking providers for candidates
    overfetch: float = Field(ge=1)
    #: smallest remainder worth truncating into (else drop)
    min_truncate_tokens: int = Field(ge=1)


def _shares(**kw: float) -> dict[SlotName, float]:
    return {s: kw[s] for s in SLOTS}


DEFAULT_PROFILES: dict[ProfileName, ContextProfile] = {
    "lean": ContextProfile(
        name="lean", reserve_share=0.25, min_reserve_tokens=512, graph_depth=1, max_graph_facts_per_seed=12,
        max_skill_references=1, max_skill_entry_tokens=2000, recent_tool_results=2, cold_after_turns=2, overfetch=1.5,
        min_truncate_tokens=48,
        shares=_shares(policy=0.10, role=0.08, project=0.04, skills=0.04, rules=0.05, references=0.03, task=0.16,
                       code=0.22, graph=0.04, memory=0.10, tools=0.14, knowledge=0.0)),
    "standard": ContextProfile(
        name="standard", reserve_share=0.2, min_reserve_tokens=1024, graph_depth=2, max_graph_facts_per_seed=30,
        max_skill_references=3, max_skill_entry_tokens=2000, recent_tool_results=4, cold_after_turns=4, overfetch=2,
        min_truncate_tokens=64,
        shares=_shares(policy=0.08, role=0.06, project=0.06, skills=0.05, rules=0.05, references=0.06, task=0.12,
                       code=0.24, graph=0.06, memory=0.12, tools=0.10, knowledge=0.0)),
    "deep": ContextProfile(
        name="deep", reserve_share=0.15, min_reserve_tokens=2048, graph_depth=3, max_graph_facts_per_seed=80,
        max_skill_references=8, max_skill_entry_tokens=2000, recent_tool_results=8, cold_after_turns=8, overfetch=2.5,
        min_truncate_tokens=64,
        shares=_shares(policy=0.06, role=0.05, project=0.08, skills=0.05, rules=0.05, references=0.08, task=0.10,
                       code=0.26, graph=0.08, memory=0.11, tools=0.08, knowledge=0.0)),
}
