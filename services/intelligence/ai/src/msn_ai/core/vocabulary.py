"""Shared vocabulary (docs/03 §3) as Python enums + mapping to/from protobuf enums.

Never redeclare these elsewhere in msn_ai. Proto enum values are prefixed (RISK_TIER_T2); domain code uses "T2".
"""
from __future__ import annotations

from enum import StrEnum

from msn.common.v1 import common_pb2 as pb


class RiskTier(StrEnum):
    T0 = "T0"; T1 = "T1"; T2 = "T2"; T3 = "T3"; T4 = "T4"  # noqa: E702


class Autonomy(StrEnum):
    L0 = "L0"; L1 = "L1"; L2 = "L2"; L3 = "L3"; L4 = "L4"  # noqa: E702


class SideEffect(StrEnum):
    SE0 = "SE0"; SE1 = "SE1"; SE2 = "SE2"; SE3 = "SE3"; SE4 = "SE4"  # noqa: E702


class ProofLevel(StrEnum):
    P0 = "P0"; P1 = "P1"; P2 = "P2"; P3 = "P3"; P4 = "P4"  # noqa: E702


class Trust(StrEnum):
    SYSTEM = "system"; APPROVED = "approved"; INTERNAL = "internal"; UNTRUSTED = "untrusted"  # noqa: E702


class DecidedBy(StrEnum):
    RULE = "rule"; MODEL = "model"; HUMAN = "human"; SYSTEM = "system"  # noqa: E702


class AgentRole(StrEnum):
    PRODUCT = "product"; BA = "ba"; ARCHITECT = "architect"; PLANNER = "planner"; DEVELOPER = "developer"  # noqa: E702
    QA = "qa"; SECURITY = "security"; DEVOPS = "devops"; REVIEWER = "reviewer"; VERIFIER = "verifier"  # noqa: E702
    DOCS = "docs"; RELEASE = "release"; ORCHESTRATOR = "orchestrator"; DESIGNER = "designer"  # noqa: E702
    DATABASE = "database"; FRONTEND = "frontend"; BACKEND = "backend"; MONITORING = "monitoring"  # noqa: E702
    AI_ENGINEER = "ai_engineer"; INTEGRATION = "integration"; COMPLIANCE = "compliance"  # noqa: E702
    TEST_PLANNER = "test_planner"; ESTIMATOR = "estimator"; SUPERVISOR = "supervisor"  # noqa: E702


# ---- proto <-> domain mapping -------------------------------------------------------------
def _pair(prefix: str, enum_cls: type[StrEnum], proto_enum: object, upper: bool = True) -> tuple[dict, dict]:
    to_pb: dict = {}
    from_pb: dict = {}
    for member in enum_cls:
        name = f"{prefix}_{member.value.upper() if upper else member.value}"
        num = getattr(proto_enum, name)
        to_pb[member] = num
        from_pb[num] = member
    return to_pb, from_pb


RISK_TO_PB, RISK_FROM_PB = _pair("RISK_TIER", RiskTier, pb)
AUTONOMY_TO_PB, AUTONOMY_FROM_PB = _pair("AUTONOMY_LEVEL", Autonomy, pb)
SE_TO_PB, SE_FROM_PB = _pair("SIDE_EFFECT_CLASS", SideEffect, pb)
PROOF_TO_PB, PROOF_FROM_PB = _pair("PROOF_LEVEL", ProofLevel, pb)
TRUST_TO_PB, TRUST_FROM_PB = _pair("TRUST_LEVEL", Trust, pb)
DECIDED_TO_PB, DECIDED_FROM_PB = _pair("DECIDED_BY", DecidedBy, pb)
ROLE_TO_PB, ROLE_FROM_PB = _pair("AGENT_ROLE", AgentRole, pb)

_ORDER = {
    RiskTier: list(RiskTier), Autonomy: list(Autonomy), SideEffect: list(SideEffect), ProofLevel: list(ProofLevel),
}


def at_least(value: StrEnum, minimum: StrEnum) -> bool:
    order = _ORDER[type(value)]
    return order.index(value) >= order.index(minimum)  # type: ignore[arg-type]


# ---------------------------------------------------------------- tolerant parsing of model output
_ROLE_SYNONYMS = {"backend": "backend", "frontend": "frontend", "front_end": "frontend", "back_end": "backend",
                  "ui_developer": "frontend", "ui_engineer": "frontend", "api_developer": "backend", "api_engineer": "backend",
                  "data_modeler": "database", "data_modeller": "database", "dba": "database", "data_architect": "database",
                  "observability": "monitoring", "incident": "monitoring", "on_call": "monitoring", "oncall": "monitoring",
                  "ml_engineer": "ai_engineer", "llm_engineer": "ai_engineer", "prompt_engineer": "ai_engineer",
                  "ai_developer": "ai_engineer", "ml": "ai_engineer", "llm": "ai_engineer",
                  "integrations": "integration", "integrator": "integration",
                  "privacy": "compliance", "gdpr": "compliance", "dpo": "compliance", "auditor": "compliance",
                  "test_plan": "test_planner", "test_designer": "test_planner", "test_analyst": "test_planner",
                  "estimation": "estimator", "estimate": "estimator",
                  "team_lead": "supervisor", "team_supervisor": "supervisor",
                  "engineer": "developer", "dev": "developer", "fullstack": "developer", "programmer": "developer", "coder": "developer", "implementer": "developer",
                  "tester": "qa", "test": "qa", "quality": "qa", "ops": "devops", "infra": "devops", "sre": "devops",
                  "writer": "docs", "documentation": "docs", "review": "reviewer", "verify": "verifier",
                  "business_analyst": "ba", "analyst": "ba", "product_manager": "product", "pm": "product",
                  "designer": "designer", "ux": "designer", "ui_designer": "designer", "ux_designer": "designer", "architecture": "architect", "planning": "planner", "secops": "security"}


def coerce_role(value: object, default: "AgentRole | None" = None) -> "AgentRole":
    """Model output → AgentRole ("Developer", "backend engineer", "QA Engineer" …); unknown ⇒ default, or ValueError
    without one (a plan naming an unknown role is invalid and falls back to the rule planner)."""
    s = str(value or "").strip().lower().replace("-", "_").replace(" ", "_")
    for r in AgentRole:
        if s == r.value:
            return r
    for key, role in _ROLE_SYNONYMS.items():
        if s == key or s.startswith(key + "_") or s.endswith("_" + key) or f"_{key}_" in f"_{s}_":
            return AgentRole(role)
    for r in AgentRole:
        if r is not AgentRole.ORCHESTRATOR and r.value in s:
            return r
    if default is None:
        raise ValueError(f"unknown agent role {value!r}")
    return default


def coerce_level(enum: type, value: object, default: object) -> object:
    """"P2 (unit tests)" → ProofLevel.P2, "se1" → SideEffect.SE1; unknown ⇒ default."""
    s = str(value or "").strip().upper()
    for m in enum:  # type: ignore[attr-defined]
        if s == m.value or s.startswith(m.value):
            return m
    return default
