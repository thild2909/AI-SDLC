"""Risk-tier process profiles (docs/03 §3.1) and side-effect defaults (docs/03 §3.3).

Ported from aeip/packages/contracts/src/vocabulary.ts (TIER_PROFILES, defaultSideEffectVerdict) and
aeip/packages/platform/src/services/plans.ts (TIER_BUDGET). The enums themselves live in msn_ai.core.vocabulary.
NOTE: these tables are domain vocabulary shared by several subsystems; candidates to move into core/ (see README).
"""
from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from typing import Literal

from msn_ai.core.vocabulary import Autonomy, ProofLevel, RiskTier, SideEffect, at_least


class ModelTier(StrEnum):
    """LLM tier resolved by the Model Gateway (`msn-<tier>` aliases; see core.llm.LLMRequest.model_tier)."""

    FAST = "fast"
    BALANCED = "balanced"
    FRONTIER = "frontier"


MODEL_TIER_ORDER: tuple[ModelTier, ...] = (ModelTier.FAST, ModelTier.BALANCED, ModelTier.FRONTIER)
RISK_ORDER: tuple[RiskTier, ...] = tuple(RiskTier)

PolicyVerdict = Literal["allow", "ask", "deny"]


@dataclass(frozen=True)
class TierBudget:
    tokens: int
    usd: float
    wall_clock_sec: int
    tool_calls: int


@dataclass(frozen=True)
class TierProfile:
    required_gates: tuple[str, ...]
    min_reviewers: int
    max_autonomy: Autonomy
    min_proof_level: ProofLevel
    repair_loops: int
    cross_vendor_verifier: bool
    requires_threat_model: bool
    planning_consensus: bool
    ambiguity_threshold: float  # max acceptable ambiguity score (0..1)
    budget: TierBudget


TIER_PROFILES: dict[RiskTier, TierProfile] = {
    RiskTier.T0: TierProfile(("G2",), 0, Autonomy.L3, ProofLevel.P1, 3, False, False, False, 0.6,
                             TierBudget(200_000, 4.0, 1800, 120)),
    RiskTier.T1: TierProfile(("G1", "G2", "G3"), 1, Autonomy.L2, ProofLevel.P2, 3, False, False, False, 0.4,
                             TierBudget(400_000, 8.0, 3600, 200)),
    RiskTier.T2: TierProfile(("G1", "G2", "G3", "G4", "G5", "GD"), 2, Autonomy.L2, ProofLevel.P3, 4, True, False, False,
                             0.25, TierBudget(800_000, 15.0, 5400, 300)),
    RiskTier.T3: TierProfile(("G0", "G1", "G2", "G3", "G4", "G5", "G6", "GD"), 3, Autonomy.L2, ProofLevel.P3, 2, True,
                             True, True, 0.15, TierBudget(1_200_000, 25.0, 7200, 300)),
    RiskTier.T4: TierProfile(("G0", "G1", "G2", "G3", "G4", "G5", "G6", "GD"), 3, Autonomy.L1, ProofLevel.P3, 2, True,
                             True, True, 0.1, TierBudget(1_200_000, 25.0, 7200, 300)),
}


def compare_risk(a: RiskTier, b: RiskTier) -> int:
    return RISK_ORDER.index(a) - RISK_ORDER.index(b)


def max_risk(a: RiskTier, b: RiskTier) -> RiskTier:
    return a if compare_risk(a, b) >= 0 else b


def default_side_effect_verdict(se: SideEffect, autonomy: Autonomy) -> PolicyVerdict:
    """Default policy verdict by side-effect class before overrides (docs/03 §3.3)."""
    if se is SideEffect.SE0:
        return "allow"
    if se is SideEffect.SE1:
        return "allow" if at_least(autonomy, Autonomy.L1) else "deny"
    if se is SideEffect.SE2:
        return "allow" if at_least(autonomy, Autonomy.L2) else "deny"
    if se is SideEffect.SE3:
        return "ask" if at_least(autonomy, Autonomy.L2) else "deny"
    return "ask" if at_least(autonomy, Autonomy.L3) else "deny"


def cap_autonomy(requested: Autonomy, tier: RiskTier) -> Autonomy:
    cap = TIER_PROFILES[tier].max_autonomy
    return cap if at_least(requested, cap) else requested
