"""Knowledge Infrastructure vocabulary (docs/modules/knowledge.md, migration 0050).

Two orthogonal axes:
  * KnowledgeBase — WHO the knowledge serves: organization (shared standards), project (one project's facts), agent
    (role definitions, skills, templates), harness (execution control), learning (verified lessons).
  * SdlcDomain   — WHAT the knowledge is about: the 12 SDLC knowledge domains (business … operational).

The memory taxonomy (msn_ai.memory.types.MemoryDomain: failure / decision / repository …) stays a separate axis;
`domain_for_memory` maps it onto SDLC domains, `domain_for_kind` maps KG node kinds.
"""
from __future__ import annotations

from enum import StrEnum
from typing import Final


class KnowledgeBase(StrEnum):
    ORGANIZATION = "organization"
    PROJECT = "project"
    AGENT = "agent"
    HARNESS = "harness"
    LEARNING = "learning"


class SdlcDomain(StrEnum):
    BUSINESS = "business"
    REQUIREMENT = "requirement"
    PRODUCT = "product"
    ARCHITECTURE = "architecture"
    DESIGN = "design"
    TECHNICAL = "technical"
    CODEBASE = "codebase"
    DATA = "data"
    TESTING = "testing"
    SECURITY = "security"
    DEVOPS = "devops"
    OPERATIONAL = "operational"


#: SDLC stage of each domain (1 requirement … 7 deployment) — mirrors knowledge.domains
DOMAIN_STAGE: Final[dict[SdlcDomain, tuple[int, str]]] = {
    SdlcDomain.BUSINESS: (1, "requirement"), SdlcDomain.REQUIREMENT: (1, "requirement"),
    SdlcDomain.PRODUCT: (2, "product"),
    SdlcDomain.ARCHITECTURE: (3, "architecture"), SdlcDomain.DESIGN: (3, "architecture"),
    SdlcDomain.TECHNICAL: (3, "architecture"),
    SdlcDomain.CODEBASE: (4, "development"), SdlcDomain.DATA: (4, "development"),
    SdlcDomain.TESTING: (5, "testing"), SdlcDomain.SECURITY: (6, "security"),
    SdlcDomain.DEVOPS: (7, "deployment"), SdlcDomain.OPERATIONAL: (7, "deployment"),
}


class ItemType(StrEnum):
    """Closed vocabulary of knowledge item types (knowledge.items.item_type CHECK)."""

    BUSINESS_MODEL = "business_model"
    BUSINESS_PROCESS = "business_process"
    BUSINESS_RULE = "business_rule"
    PRODUCT_VISION = "product_vision"
    PRD = "prd"
    UX_FLOW = "ux_flow"
    WIREFRAME = "wireframe"
    DESIGN_SYSTEM = "design_system"
    CODING_STANDARD = "coding_standard"
    TECH_STACK = "tech_stack"
    LICENSE_POLICY = "license_policy"
    TECHNICAL_DECISION = "technical_decision"
    ARCHITECTURE_CONSTRAINT = "architecture_constraint"
    SYSTEM_DESIGN = "system_design"
    API_DESIGN = "api_design"
    ERD = "erd"
    DATA_DICTIONARY = "data_dictionary"
    TEST_PLAN = "test_plan"
    TEST_CASE = "test_case"
    SECURITY_POLICY = "security_policy"
    COMPLIANCE_CONTROL = "compliance_control"
    RUNBOOK = "runbook"
    OPERATIONAL_NOTE = "operational_note"
    PROJECT_CONSTRAINT = "project_constraint"
    DOCUMENT = "document"


#: default SDLC domain of each item type (an item may be filed elsewhere explicitly, e.g. a `document`)
ITEM_DOMAIN: Final[dict[ItemType, SdlcDomain]] = {
    ItemType.BUSINESS_MODEL: SdlcDomain.BUSINESS, ItemType.BUSINESS_PROCESS: SdlcDomain.BUSINESS,
    ItemType.BUSINESS_RULE: SdlcDomain.BUSINESS,
    ItemType.PRODUCT_VISION: SdlcDomain.PRODUCT, ItemType.PRD: SdlcDomain.PRODUCT,
    ItemType.UX_FLOW: SdlcDomain.DESIGN, ItemType.WIREFRAME: SdlcDomain.DESIGN, ItemType.DESIGN_SYSTEM: SdlcDomain.DESIGN,
    ItemType.CODING_STANDARD: SdlcDomain.TECHNICAL, ItemType.TECH_STACK: SdlcDomain.TECHNICAL,
    ItemType.LICENSE_POLICY: SdlcDomain.TECHNICAL, ItemType.TECHNICAL_DECISION: SdlcDomain.TECHNICAL,
    ItemType.ARCHITECTURE_CONSTRAINT: SdlcDomain.ARCHITECTURE, ItemType.SYSTEM_DESIGN: SdlcDomain.ARCHITECTURE,
    ItemType.API_DESIGN: SdlcDomain.ARCHITECTURE,
    ItemType.ERD: SdlcDomain.DATA, ItemType.DATA_DICTIONARY: SdlcDomain.DATA,
    ItemType.TEST_PLAN: SdlcDomain.TESTING, ItemType.TEST_CASE: SdlcDomain.TESTING,
    ItemType.SECURITY_POLICY: SdlcDomain.SECURITY, ItemType.COMPLIANCE_CONTROL: SdlcDomain.SECURITY,
    ItemType.RUNBOOK: SdlcDomain.OPERATIONAL, ItemType.OPERATIONAL_NOTE: SdlcDomain.OPERATIONAL,
    ItemType.PROJECT_CONSTRAINT: SdlcDomain.REQUIREMENT, ItemType.DOCUMENT: SdlcDomain.PRODUCT,
}

#: item types that are organization-wide by default (kb=organization, project_id NULL)
ORGANIZATION_TYPES: Final[frozenset[ItemType]] = frozenset({
    ItemType.CODING_STANDARD, ItemType.TECH_STACK, ItemType.LICENSE_POLICY, ItemType.SECURITY_POLICY,
    ItemType.COMPLIANCE_CONTROL})

#: KG node kind → SDLC domain (mirrors the 0050 backfill)
KIND_DOMAIN: Final[dict[str, SdlcDomain]] = {
    "requirement": SdlcDomain.REQUIREMENT, "spec": SdlcDomain.REQUIREMENT, "glossary_term": SdlcDomain.BUSINESS,
    "project": SdlcDomain.PRODUCT, "work_item": SdlcDomain.PRODUCT,
    "adr": SdlcDomain.ARCHITECTURE, "component": SdlcDomain.ARCHITECTURE, "service": SdlcDomain.ARCHITECTURE,
    "api_endpoint": SdlcDomain.ARCHITECTURE, "design": SdlcDomain.DESIGN, "technology": SdlcDomain.TECHNICAL,
    "dependency": SdlcDomain.CODEBASE, "repository": SdlcDomain.CODEBASE, "module": SdlcDomain.CODEBASE,
    "code_change": SdlcDomain.CODEBASE, "datastore": SdlcDomain.DATA, "table": SdlcDomain.DATA,
    "test_run": SdlcDomain.TESTING, "finding": SdlcDomain.SECURITY, "environment": SdlcDomain.DEVOPS,
    "release": SdlcDomain.DEVOPS, "incident": SdlcDomain.OPERATIONAL, "failure": SdlcDomain.OPERATIONAL,
    "recovery": SdlcDomain.OPERATIONAL,
}

#: memory domain → SDLC domain (None = cross-SDLC: task / learning / preference … are not SDLC knowledge)
MEMORY_DOMAIN: Final[dict[str, SdlcDomain | None]] = {
    "project": SdlcDomain.PRODUCT, "repository": SdlcDomain.CODEBASE, "architecture": SdlcDomain.ARCHITECTURE,
    "decision": SdlcDomain.ARCHITECTURE, "environment": SdlcDomain.DEVOPS, "verification": SdlcDomain.TESTING,
    "security": SdlcDomain.SECURITY, "glossary": SdlcDomain.BUSINESS, "organization": SdlcDomain.TECHNICAL,
    "shared": SdlcDomain.TECHNICAL, "failure": None, "task": None, "learning": None, "preference": None,
    "strategic": None, "negative": None,
}

#: memory domains that belong to the Learning KB
LEARNING_MEMORY_DOMAINS: Final[frozenset[str]] = frozenset({"learning", "failure", "negative", "verification"})


def domain_for_kind(kind: str) -> SdlcDomain | None:
    return KIND_DOMAIN.get(kind)


def domain_for_memory(domain: str) -> SdlcDomain | None:
    return MEMORY_DOMAIN.get(domain)


def kb_for_memory(domain: str, scope: str) -> KnowledgeBase:
    if domain in LEARNING_MEMORY_DOMAINS:
        return KnowledgeBase.LEARNING
    return KnowledgeBase.ORGANIZATION if scope in ("tenant", "global_msn") else KnowledgeBase.PROJECT


#: platform default least-privilege matrix: role → (readable domains, writable domains). Mirrors the 0050 seed of
#: knowledge.role_domain_access (tenant rows override a role). Write implies read.
_D = SdlcDomain
DEFAULT_ROLE_ACCESS: Final[dict[str, tuple[frozenset[SdlcDomain], frozenset[SdlcDomain]]]] = {
    "product": (frozenset({_D.BUSINESS, _D.REQUIREMENT, _D.PRODUCT}), frozenset({_D.PRODUCT})),
    "ba": (frozenset({_D.BUSINESS, _D.REQUIREMENT, _D.PRODUCT}), frozenset({_D.BUSINESS, _D.REQUIREMENT})),
    "architect": (frozenset({_D.REQUIREMENT, _D.PRODUCT, _D.ARCHITECTURE, _D.TECHNICAL, _D.SECURITY, _D.DATA}),
                  frozenset({_D.ARCHITECTURE, _D.TECHNICAL})),
    "planner": (frozenset({_D.REQUIREMENT, _D.PRODUCT, _D.ARCHITECTURE}), frozenset()),
    "estimator": (frozenset({_D.REQUIREMENT, _D.PRODUCT, _D.ARCHITECTURE}), frozenset()),
    "designer": (frozenset({_D.BUSINESS, _D.PRODUCT, _D.REQUIREMENT, _D.DESIGN, _D.TECHNICAL}), frozenset({_D.DESIGN})),
    "database": (frozenset({_D.BUSINESS, _D.ARCHITECTURE, _D.TECHNICAL, _D.DATA}), frozenset({_D.DATA})),
    "frontend": (frozenset({_D.PRODUCT, _D.REQUIREMENT, _D.DESIGN, _D.ARCHITECTURE, _D.TECHNICAL, _D.CODEBASE}),
                 frozenset({_D.CODEBASE})),
    "backend": (frozenset({_D.REQUIREMENT, _D.ARCHITECTURE, _D.TECHNICAL, _D.CODEBASE, _D.DATA, _D.SECURITY}),
                frozenset({_D.CODEBASE})),
    "developer": (frozenset({_D.REQUIREMENT, _D.ARCHITECTURE, _D.DESIGN, _D.TECHNICAL, _D.CODEBASE, _D.DATA}),
                  frozenset({_D.CODEBASE})),
    "ai_engineer": (frozenset({_D.REQUIREMENT, _D.ARCHITECTURE, _D.TECHNICAL, _D.CODEBASE, _D.DATA}),
                    frozenset({_D.CODEBASE})),
    "integration": (frozenset({_D.REQUIREMENT, _D.ARCHITECTURE, _D.TECHNICAL, _D.CODEBASE, _D.SECURITY}),
                    frozenset({_D.CODEBASE})),
    "test_planner": (frozenset({_D.REQUIREMENT, _D.PRODUCT, _D.TESTING}), frozenset({_D.TESTING})),
    "qa": (frozenset({_D.REQUIREMENT, _D.PRODUCT, _D.TESTING, _D.CODEBASE, _D.SECURITY}), frozenset({_D.TESTING})),
    "verifier": (frozenset({_D.REQUIREMENT, _D.TESTING, _D.CODEBASE}), frozenset()),
    "reviewer": (frozenset({_D.ARCHITECTURE, _D.TECHNICAL, _D.CODEBASE, _D.SECURITY, _D.TESTING}), frozenset()),
    "security": (frozenset({_D.ARCHITECTURE, _D.TECHNICAL, _D.CODEBASE, _D.SECURITY, _D.DEVOPS}),
                 frozenset({_D.SECURITY})),
    "compliance": (frozenset({_D.REQUIREMENT, _D.ARCHITECTURE, _D.DATA, _D.SECURITY}), frozenset({_D.SECURITY})),
    "devops": (frozenset({_D.ARCHITECTURE, _D.TECHNICAL, _D.DEVOPS, _D.OPERATIONAL}), frozenset({_D.DEVOPS})),
    "release": (frozenset({_D.TESTING, _D.DEVOPS, _D.OPERATIONAL}), frozenset({_D.DEVOPS})),
    "monitoring": (frozenset({_D.ARCHITECTURE, _D.DEVOPS, _D.OPERATIONAL}), frozenset({_D.OPERATIONAL})),
    "docs": (frozenset({_D.PRODUCT, _D.REQUIREMENT, _D.ARCHITECTURE, _D.TECHNICAL}), frozenset()),
    "supervisor": (frozenset({_D.REQUIREMENT, _D.ARCHITECTURE, _D.TESTING, _D.SECURITY}), frozenset()),
    "orchestrator": (frozenset({_D.BUSINESS, _D.REQUIREMENT, _D.PRODUCT}), frozenset()),
}
del _D


def default_readable(role: str) -> frozenset[SdlcDomain]:
    r, w = DEFAULT_ROLE_ACCESS.get(role, (frozenset(), frozenset()))
    return r | w


def default_writable(role: str) -> frozenset[SdlcDomain]:
    return DEFAULT_ROLE_ACCESS.get(role, (frozenset(), frozenset()))[1]
