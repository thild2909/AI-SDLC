"""Decision Plane (docs/03 §5.2): judgment points with rule twins + closed-question model judges.

The Decision Plane has no gRPC service of its own: IntelligenceService.AssessRisk (msn_ai.product) and the
FeatureGraph (msn_ai.agents) consume it in-process. `register` therefore mounts nothing.
"""
from __future__ import annotations

from typing import Any

from .plane import (
    AgreementStats,
    ClosedAnswerError,
    ClosedQuestion,
    ClosedQuestionModel,
    DecisionPlane,
    HumanOverride,
    InMemoryJudgmentStore,
    JudgmentMode,
    JudgmentPoint,
    JudgmentRecord,
    LLMClosedQuestionModel,
    ModelJudge,
    Outcome,
    PgJudgmentStore,
    PromotionCriteria,
    PromotionRecommendation,
    validate_answers,
)
from .points import (
    AMBIGUITY_THRESHOLD_POINT,
    INTENT_POINT,
    INTENTS,
    MODEL_TIER_POINT,
    NEEDS_HUMAN_POINT,
    RISK_TIER_POINT,
    AmbiguityThresholdInput,
    Intent,
    IntentInput,
    ModelTierInput,
    NeedsHumanInput,
    RiskFlags,
    RiskSignals,
    WorkItemKind,
    default_plane,
    derive_modules,
    intent_rule,
    kind_for,
    risk_rule,
)
from .profiles import TIER_PROFILES, ModelTier, TierProfile, cap_autonomy, default_side_effect_verdict
from .wiring import build_decision_plane, parse_modes


def register(server: Any, deps: Any) -> list[str]:
    return []


__all__ = [
    "AMBIGUITY_THRESHOLD_POINT",
    "INTENTS",
    "INTENT_POINT",
    "MODEL_TIER_POINT",
    "NEEDS_HUMAN_POINT",
    "RISK_TIER_POINT",
    "TIER_PROFILES",
    "AgreementStats",
    "AmbiguityThresholdInput",
    "ClosedAnswerError",
    "ClosedQuestion",
    "ClosedQuestionModel",
    "DecisionPlane",
    "HumanOverride",
    "InMemoryJudgmentStore",
    "Intent",
    "IntentInput",
    "JudgmentMode",
    "JudgmentPoint",
    "JudgmentRecord",
    "LLMClosedQuestionModel",
    "ModelJudge",
    "ModelTier",
    "ModelTierInput",
    "NeedsHumanInput",
    "Outcome",
    "PgJudgmentStore",
    "PromotionCriteria",
    "PromotionRecommendation",
    "RiskFlags",
    "RiskSignals",
    "TierProfile",
    "WorkItemKind",
    "build_decision_plane",
    "cap_autonomy",
    "default_plane",
    "default_side_effect_verdict",
    "derive_modules",
    "intent_rule",
    "kind_for",
    "parse_modes",
    "register",
    "risk_rule",
    "validate_answers",
]
