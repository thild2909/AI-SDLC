"""Typed content of knowledge items (docs/modules/knowledge.md, knowledge.item_versions.content).

One Pydantic model per `ItemType` (`CONTENT_MODELS`). The models are deliberately permissive — apart from the one
field that carries the item's meaning (summary / statement / vision / decision / title) everything is optional, and
unknown fields are KEPT (`extra="allow"`) so imported documents are never silently truncated — but every declared
field is typed. The three policy types (tech_stack, license_policy, architecture_constraint) reuse the stricter shared
contract in `policy_models` because review gates enforce them.

`validate_content(item_type, raw)` → typed model (accepts snake_case and camelCase keys); `content_dict(model)` → the
canonical JSON stored in jsonb (snake_case, no nulls); `render_body(item_type, content, title=)` → plain text used for
retrieval and the Context Engine. Rendered text is DATA (CONVENTIONS invariant): it is framed by the Context Engine,
never executed as instructions.
"""
from __future__ import annotations

from typing import Any, ClassVar, Final, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from pydantic.alias_generators import to_camel

from .domains import ItemType
from .policy_models import ArchitectureConstraintContent, LicensePolicyContent, TechStackContent

Priority = Literal["critical", "high", "medium", "low"]


class ContentError(ValueError):
    """Content does not validate against the item type's model."""

    def __init__(self, item_type: str, message: str, errors: list[dict[str, Any]] | None = None) -> None:
        super().__init__(f"invalid {item_type} content: {message}")
        self.item_type = item_type
        self.errors = errors or []


class _C(BaseModel):
    """Base of the permissive content models: snake_case or camelCase input, unknown fields kept."""

    model_config = ConfigDict(extra="allow", alias_generator=to_camel, populate_by_name=True,
                              str_strip_whitespace=True)


_TEXT = Field(default=None, max_length=20_000)
_REQ = Field(min_length=1, max_length=20_000)


# ---------------------------------------------------------------- business
class BusinessModelContent(_C):
    summary: str = _REQ
    value_proposition: str | None = _TEXT
    customer_segments: list[str] = Field(default_factory=list)
    channels: list[str] = Field(default_factory=list)
    revenue_streams: list[str] = Field(default_factory=list)
    key_partners: list[str] = Field(default_factory=list)
    key_activities: list[str] = Field(default_factory=list)
    cost_structure: list[str] = Field(default_factory=list)


class ProcessStep(_C):
    name: str = Field(min_length=1, max_length=500)
    actor: str | None = None
    description: str | None = _TEXT
    system: str | None = None


class BusinessProcessContent(_C):
    summary: str = _REQ
    owner: str | None = None
    actors: list[str] = Field(default_factory=list)
    triggers: list[str] = Field(default_factory=list)
    steps: list[ProcessStep] = Field(default_factory=list)
    inputs: list[str] = Field(default_factory=list)
    outputs: list[str] = Field(default_factory=list)
    sla: str | None = None


class BusinessRuleContent(_C):
    statement: str = _REQ
    rationale: str | None = _TEXT
    conditions: list[str] = Field(default_factory=list)
    exceptions: list[str] = Field(default_factory=list)
    examples: list[str] = Field(default_factory=list)
    source: str | None = None
    severity: Literal["must", "should", "may"] | None = None


# ---------------------------------------------------------------- product
class ProductVisionContent(_C):
    vision: str = _REQ
    target_users: list[str] = Field(default_factory=list)
    problems: list[str] = Field(default_factory=list)
    goals: list[str] = Field(default_factory=list)
    non_goals: list[str] = Field(default_factory=list)
    success_metrics: list[str] = Field(default_factory=list)
    differentiators: list[str] = Field(default_factory=list)


class PrdRequirement(_C):
    id: str | None = Field(default=None, max_length=120)
    text: str = Field(min_length=1, max_length=5000)
    kind: Literal["functional", "non_functional", "constraint"] | None = None
    priority: Priority | None = None
    acceptance_criteria: list[str] = Field(default_factory=list)


class PrdContent(_C):
    summary: str = _REQ
    problem: str | None = _TEXT
    goals: list[str] = Field(default_factory=list)
    non_goals: list[str] = Field(default_factory=list)
    personas: list[str] = Field(default_factory=list)
    requirements: list[PrdRequirement] = Field(default_factory=list)
    user_stories: list[str] = Field(default_factory=list)
    acceptance_criteria: list[str] = Field(default_factory=list)
    success_metrics: list[str] = Field(default_factory=list)
    open_questions: list[str] = Field(default_factory=list)
    release: str | None = None


# ---------------------------------------------------------------- design
class UxStep(_C):
    screen: str | None = None
    action: str = Field(min_length=1, max_length=2000)
    result: str | None = None


class UxFlowContent(_C):
    summary: str = _REQ
    persona: str | None = None
    entry_points: list[str] = Field(default_factory=list)
    steps: list[UxStep] = Field(default_factory=list)
    exit_points: list[str] = Field(default_factory=list)
    edge_cases: list[str] = Field(default_factory=list)


class WireframeContent(_C):
    summary: str = _REQ
    screen: str | None = None
    components: list[str] = Field(default_factory=list)
    states: list[str] = Field(default_factory=list)
    interactions: list[str] = Field(default_factory=list)
    image_ref: str | None = Field(default=None, description="blob / attachment reference of the wireframe image")
    notes: str | None = _TEXT


class DesignComponent(_C):
    name: str = Field(min_length=1, max_length=200)
    usage: str | None = None
    variants: list[str] = Field(default_factory=list)


class DesignSystemContent(_C):
    summary: str = _REQ
    principles: list[str] = Field(default_factory=list)
    #: token group → {token name → value}, e.g. {"color": {"primary": "#0050b3"}}
    tokens: dict[str, dict[str, str]] = Field(default_factory=dict)
    components: list[DesignComponent] = Field(default_factory=list)
    accessibility: list[str] = Field(default_factory=list)


# ---------------------------------------------------------------- technical / architecture
class CodingRule(_C):
    id: str | None = Field(default=None, max_length=120)
    rule: str = Field(min_length=1, max_length=4000)
    rationale: str | None = None
    severity: Literal["error", "warning", "info"] | None = None
    example: str | None = None


class CodingStandardContent(_C):
    summary: str = _REQ
    languages: list[str] = Field(default_factory=list)
    rules: list[CodingRule] = Field(default_factory=list)
    tooling: list[str] = Field(default_factory=list, description="linters / formatters enforcing the standard")
    applies_to_paths: list[str] = Field(default_factory=list)


class TechnicalDecisionContent(_C):
    decision: str = _REQ
    context: str | None = _TEXT
    alternatives: list[str] = Field(default_factory=list)
    consequences: list[str] = Field(default_factory=list)
    decision_status: Literal["proposed", "accepted", "deprecated", "superseded"] | None = None
    adr_ref: str | None = None


class SystemComponent(_C):
    name: str = Field(min_length=1, max_length=200)
    responsibility: str | None = None
    technology: str | None = None
    owns_data: list[str] = Field(default_factory=list)


class SystemDesignContent(_C):
    summary: str = _REQ
    components: list[SystemComponent] = Field(default_factory=list)
    interactions: list[str] = Field(default_factory=list)
    quality_attributes: list[str] = Field(default_factory=list)
    deployment: str | None = _TEXT
    risks: list[str] = Field(default_factory=list)


class ApiEndpoint(_C):
    method: str | None = Field(default=None, max_length=20)
    path: str = Field(min_length=1, max_length=500)
    summary: str | None = None
    request: str | None = None
    response: str | None = None
    auth: str | None = None
    errors: list[str] = Field(default_factory=list)


class ApiDesignContent(_C):
    summary: str = _REQ
    style: Literal["rest", "grpc", "graphql", "event", "other"] | None = None
    base_path: str | None = None
    api_version: str | None = None
    auth: str | None = None
    endpoints: list[ApiEndpoint] = Field(default_factory=list)
    conventions: list[str] = Field(default_factory=list)


# ---------------------------------------------------------------- data
class ErdAttribute(_C):
    name: str = Field(min_length=1, max_length=200)
    type: str | None = None
    primary_key: bool = False
    #: "<entity>.<attribute>" this attribute references
    foreign_key: str | None = None
    nullable: bool | None = None
    unique: bool | None = None
    description: str | None = None


class ErdEntity(_C):
    name: str = Field(min_length=1, max_length=200)
    description: str | None = None
    attributes: list[ErdAttribute] = Field(default_factory=list)


class ErdRelation(_C):
    from_entity: str = Field(min_length=1, max_length=200)
    to_entity: str = Field(min_length=1, max_length=200)
    cardinality: Literal["1:1", "1:N", "N:1", "N:M"] | None = None
    label: str | None = None


class ErdContent(_C):
    summary: str = _REQ
    entities: list[ErdEntity] = Field(default_factory=list)
    relations: list[ErdRelation] = Field(default_factory=list)


class DataField(_C):
    name: str = Field(min_length=1, max_length=200)
    entity: str | None = None
    type: str | None = None
    description: str | None = None
    allowed_values: list[str] = Field(default_factory=list)
    example: str | None = None
    pii: bool | None = None
    classification: Literal["public", "internal", "confidential", "restricted"] | None = None


class DataDictionaryContent(_C):
    summary: str = _REQ
    fields: list[DataField] = Field(default_factory=list)


# ---------------------------------------------------------------- testing
class TestPlanContent(_C):
    __test__: ClassVar[bool] = False
    summary: str = _REQ
    scope: list[str] = Field(default_factory=list)
    out_of_scope: list[str] = Field(default_factory=list)
    strategy: str | None = _TEXT
    levels: list[str] = Field(default_factory=list, description="unit / integration / e2e / performance …")
    environments: list[str] = Field(default_factory=list)
    entry_criteria: list[str] = Field(default_factory=list)
    exit_criteria: list[str] = Field(default_factory=list)
    risks: list[str] = Field(default_factory=list)
    test_case_ids: list[str] = Field(default_factory=list)


class TestStep(_C):
    __test__: ClassVar[bool] = False
    action: str = Field(min_length=1, max_length=4000)
    expected: str | None = None
    data: str | None = None


class TestCaseContent(_C):
    __test__: ClassVar[bool] = False
    id: str | None = Field(default=None, max_length=120, description="human key, e.g. TC-001")
    title: str = Field(min_length=1, max_length=500)
    ac_refs: list[str] = Field(default_factory=list, description="acceptance criteria this case verifies")
    preconditions: list[str] = Field(default_factory=list)
    steps: list[TestStep] = Field(default_factory=list)
    expected: str | None = _TEXT
    priority: Priority | None = None
    automation_status: Literal["manual", "automated", "planned", "not_automatable"] | None = None
    automation_ref: str | None = None
    linked_requirement_ids: list[str] = Field(default_factory=list)


# ---------------------------------------------------------------- security
class SecurityRule(_C):
    id: str | None = Field(default=None, max_length=120)
    statement: str = Field(min_length=1, max_length=4000)
    severity: Literal["blocking", "high", "medium", "low"] | None = None


class SecurityPolicyContent(_C):
    summary: str = _REQ
    rules: list[SecurityRule] = Field(default_factory=list)
    applies_to: list[str] = Field(default_factory=list)
    exceptions: list[str] = Field(default_factory=list)
    owner: str | None = None


class ComplianceControlContent(_C):
    statement: str = _REQ
    control_id: str | None = Field(default=None, max_length=120)
    framework: str | None = Field(default=None, max_length=120, description="ISO27001 / SOC2 / GDPR / PCI-DSS …")
    evidence_required: list[str] = Field(default_factory=list)
    owner: str | None = None
    frequency: str | None = None
    applies_to: list[str] = Field(default_factory=list)


# ---------------------------------------------------------------- operations
class RunbookStep(_C):
    action: str = Field(min_length=1, max_length=4000)
    command: str | None = None
    verify: str | None = None


class RunbookContent(_C):
    summary: str = _REQ
    service: str | None = None
    triggers: list[str] = Field(default_factory=list)
    prerequisites: list[str] = Field(default_factory=list)
    steps: list[RunbookStep] = Field(default_factory=list)
    rollback: list[str] = Field(default_factory=list)
    escalation: str | None = None


class OperationalNoteContent(_C):
    summary: str = _REQ
    service: str | None = None
    severity: Literal["sev1", "sev2", "sev3", "sev4", "info"] | None = None
    observed_at: str | None = None
    details: str | None = _TEXT
    follow_ups: list[str] = Field(default_factory=list)


class ProjectConstraintContent(_C):
    statement: str = _REQ
    kind: Literal["budget", "timeline", "technology", "regulatory", "resource", "quality", "other"] | None = None
    rationale: str | None = _TEXT
    severity: Literal["hard", "soft"] | None = None


class DocumentContent(_C):
    summary: str | None = _TEXT
    text: str = Field(default="", max_length=2_000_000)
    source_id: str | None = Field(default=None, description="knowledge.sources row holding the ingested original")


CONTENT_MODELS: Final[dict[ItemType, type[BaseModel]]] = {
    ItemType.BUSINESS_MODEL: BusinessModelContent,
    ItemType.BUSINESS_PROCESS: BusinessProcessContent,
    ItemType.BUSINESS_RULE: BusinessRuleContent,
    ItemType.PRODUCT_VISION: ProductVisionContent,
    ItemType.PRD: PrdContent,
    ItemType.UX_FLOW: UxFlowContent,
    ItemType.WIREFRAME: WireframeContent,
    ItemType.DESIGN_SYSTEM: DesignSystemContent,
    ItemType.CODING_STANDARD: CodingStandardContent,
    ItemType.TECH_STACK: TechStackContent,
    ItemType.LICENSE_POLICY: LicensePolicyContent,
    ItemType.TECHNICAL_DECISION: TechnicalDecisionContent,
    ItemType.ARCHITECTURE_CONSTRAINT: ArchitectureConstraintContent,
    ItemType.SYSTEM_DESIGN: SystemDesignContent,
    ItemType.API_DESIGN: ApiDesignContent,
    ItemType.ERD: ErdContent,
    ItemType.DATA_DICTIONARY: DataDictionaryContent,
    ItemType.TEST_PLAN: TestPlanContent,
    ItemType.TEST_CASE: TestCaseContent,
    ItemType.SECURITY_POLICY: SecurityPolicyContent,
    ItemType.COMPLIANCE_CONTROL: ComplianceControlContent,
    ItemType.RUNBOOK: RunbookContent,
    ItemType.OPERATIONAL_NOTE: OperationalNoteContent,
    ItemType.PROJECT_CONSTRAINT: ProjectConstraintContent,
    ItemType.DOCUMENT: DocumentContent,
}


def validate_content(item_type: ItemType | str, raw: dict[str, Any] | BaseModel) -> BaseModel:
    """Validate `raw` against the item type's content model; ContentError (a ValueError) when it does not fit."""
    try:
        t = ItemType(item_type)
    except ValueError:
        raise ContentError(str(item_type), "unknown item type") from None
    model = CONTENT_MODELS[t]
    if isinstance(raw, model):
        return raw
    if isinstance(raw, BaseModel):
        raw = raw.model_dump(mode="json")
    if not isinstance(raw, dict):
        raise ContentError(t.value, "content must be a JSON object")
    try:
        return model.model_validate(raw)
    except ValidationError as exc:
        errs = [{"loc": ".".join(str(x) for x in e["loc"]), "msg": e["msg"]} for e in exc.errors()]
        first = errs[0] if errs else {"loc": "", "msg": "invalid"}
        raise ContentError(t.value, f"{first['loc']}: {first['msg']}", errs) from None


def content_dict(model: BaseModel) -> dict[str, Any]:
    """Canonical stored form: snake_case field names, nulls dropped, JSON types only."""
    out: dict[str, Any] = model.model_dump(mode="json", exclude_none=True, by_alias=False)
    return out


# ---------------------------------------------------------------- rendering (retrieval / context text)
def _label(key: str) -> str:
    return key.replace("_", " ").strip().capitalize()


def _scalar(v: Any) -> str:
    if isinstance(v, bool):
        return "yes" if v else "no"
    return str(v)


def _inline(d: dict[str, Any]) -> str:
    parts: list[str] = []
    for k, v in d.items():
        if v in (None, "", [], {}, False) and k != "primary_key":
            continue
        if isinstance(v, list):
            if v and all(not isinstance(x, (dict, list)) for x in v):
                parts.append(f"{_label(k)}: {', '.join(_scalar(x) for x in v)}")
            else:
                parts.append(f"{_label(k)}: " + "; ".join(_inline(x) if isinstance(x, dict) else _scalar(x)
                                                         for x in v))
        elif isinstance(v, dict):
            parts.append(f"{_label(k)}: {_inline(v)}")
        elif v is not False:
            parts.append(f"{_label(k)}: {_scalar(v)}")
    return "; ".join(parts)


def _render_generic(d: dict[str, Any], lead_keys: tuple[str, ...]) -> list[str]:
    lines: list[str] = []
    for k in lead_keys:
        v = d.get(k)
        if isinstance(v, str) and v:
            lines.append(v)
    for k, v in d.items():
        if k in lead_keys or v in (None, "", [], {}):
            continue
        if isinstance(v, list):
            lines.append(f"{_label(k)}:")
            for x in v:
                lines.append(f"- {_inline(x) if isinstance(x, dict) else _scalar(x)}")
        elif isinstance(v, dict):
            lines.append(f"{_label(k)}:")
            for kk, vv in v.items():
                lines.append(f"- {kk}: {_inline(vv) if isinstance(vv, dict) else _scalar(vv)}")
        else:
            lines.append(f"{_label(k)}: {_scalar(v)}")
    return lines


def _render_erd(d: dict[str, Any]) -> list[str]:
    lines = [d["summary"]] if d.get("summary") else []
    for e in d.get("entities", []):
        lines.append(f"Entity {e['name']}" + (f" — {e['description']}" if e.get("description") else ""))
        for a in e.get("attributes", []):
            flags = [f for f, on in (("PK", a.get("primary_key")), ("unique", a.get("unique")),
                                     ("nullable", a.get("nullable"))) if on]
            if a.get("foreign_key"):
                flags.append(f"FK → {a['foreign_key']}")
            desc = f" — {a['description']}" if a.get("description") else ""
            lines.append(f"- {e['name']}.{a['name']}: {a.get('type') or '?'}"
                         + (f" ({', '.join(flags)})" if flags else "") + desc)
    for r in d.get("relations", []):
        lines.append(f"Relation {r['from_entity']} {r.get('cardinality') or '—'} {r['to_entity']}"
                     + (f" ({r['label']})" if r.get("label") else ""))
    return lines


def _render_test_case(d: dict[str, Any]) -> list[str]:
    head = f"{d['id']}: {d['title']}" if d.get("id") else d["title"]
    lines = [f"Test case {head}"]
    meta = [f"priority {d['priority']}" if d.get("priority") else "",
            f"automation {d['automation_status']}" if d.get("automation_status") else ""]
    if any(meta):
        lines.append(", ".join(m for m in meta if m).capitalize())
    if d.get("linked_requirement_ids"):
        lines.append("Requirements: " + ", ".join(d["linked_requirement_ids"]))
    if d.get("ac_refs"):
        lines.append("Acceptance criteria: " + ", ".join(d["ac_refs"]))
    if d.get("preconditions"):
        lines.append("Preconditions:")
        lines.extend(f"- {p}" for p in d["preconditions"])
    for i, s in enumerate(d.get("steps", []), 1):
        lines.append(f"{i}. {s['action']}" + (f" → expect: {s['expected']}" if s.get("expected") else ""))
    if d.get("expected"):
        lines.append(f"Expected: {d['expected']}")
    rest = {k: v for k, v in d.items() if k not in {"id", "title", "priority", "automation_status",
                                                     "linked_requirement_ids", "ac_refs", "preconditions", "steps",
                                                     "expected"}}
    return lines + _render_generic(rest, ())


_LEAD: Final[tuple[str, ...]] = ("summary", "statement", "vision", "decision", "text")


def render_body(item_type: ItemType | str, content: dict[str, Any] | BaseModel, title: str | None = None) -> str:
    """Plain text of an item version (stored in item_versions.body; what retrieval indexes and agents read)."""
    t = ItemType(item_type)
    model = validate_content(t, content)
    d = content_dict(model)
    if t is ItemType.ERD:
        lines = _render_erd(d)
    elif t is ItemType.TEST_CASE:
        lines = _render_test_case(d)
    else:
        lines = _render_generic(d, _LEAD)
    header = f"{title} ({t.value.replace('_', ' ')})" if title else ""
    return "\n".join([header, *lines] if header else lines).strip()


__all__ = [
    "CONTENT_MODELS",
    "ApiDesignContent",
    "BusinessModelContent",
    "BusinessProcessContent",
    "BusinessRuleContent",
    "CodingStandardContent",
    "ComplianceControlContent",
    "ContentError",
    "DataDictionaryContent",
    "DesignSystemContent",
    "DocumentContent",
    "ErdContent",
    "OperationalNoteContent",
    "PrdContent",
    "ProductVisionContent",
    "ProjectConstraintContent",
    "RunbookContent",
    "SecurityPolicyContent",
    "SystemDesignContent",
    "TechnicalDecisionContent",
    "TestCaseContent",
    "TestPlanContent",
    "UxFlowContent",
    "WireframeContent",
    "content_dict",
    "render_body",
    "validate_content",
]
