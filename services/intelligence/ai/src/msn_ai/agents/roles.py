"""Agent role catalogue: typed models + loader for the Markdown/JSON sources in the repo `agents/` directory
(converted from aeip/agents/*.yaml; docs/03 §7.2, OMC OM5, ECC agent-ir).

Prose (description, goals, instruction sections, completion criteria) lives in `agents/roles/<role>.md`, typed
metadata in `agents/roles/<role>.json` (JSON Schema `agents/schema/role.schema.json`); both merge into a validated
Pydantic `RoleDefinition`: goals, instruction sections (code-owned vs tenant-overridable),
allowed/denied capabilities (deny wins), output schema, completion criteria, model tier hint, side-effect ceiling.
Invariant (OM5/docs/03 §9.5): verifier, reviewer and security (and the other analysis roles) can NEVER write —
enforced by validation, so no overlay or edit can grant them a writing capability.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    ValidationError,
    field_validator,
    model_validator,
)

from msn_ai.core.jsonschema import validate_json
from msn_ai.core.vocabulary import AgentRole, SideEffect, at_least
from msn_ai.decision.profiles import ModelTier

from .capabilities import CAPABILITY_RE, effective, expand_all, mapping_for
from .outputs import OUTPUT_SCHEMAS
from .sources import (
    AgentSourceError,
    agents_dir,
    load_role_metadata,
    load_shared_section,
    load_skills,
    parse_role_markdown,
    role_files,
)

SectionOwnership = Literal["code", "configurable"]
HookProfile = Literal["minimal", "standard", "strict"]
SandboxProfile = Literal["readonly-analysis", "dev-build", "browser-qa", "deploy-runner"]
NON_WRITING_ROLES = frozenset({AgentRole.VERIFIER, AgentRole.REVIEWER, AgentRole.SECURITY, AgentRole.ARCHITECT,
                               AgentRole.PLANNER, AgentRole.PRODUCT, AgentRole.BA, AgentRole.DESIGNER,
                               AgentRole.DATABASE, AgentRole.MONITORING, AgentRole.COMPLIANCE,
                               AgentRole.TEST_PLANNER, AgentRole.ESTIMATOR, AgentRole.SUPERVISOR})
SCHEMA_PREFIX = "msn://schemas/agents/"


class InstructionSection(BaseModel):
    id: str = Field(pattern=r"^[a-z][a-z0-9-]*$")
    title: str = Field(min_length=1)
    body: str = Field(min_length=1)
    ownership: SectionOwnership  # code: platform-owned, never overridable by tenants


class RoleDefinition(BaseModel):
    role: AgentRole
    version: str = Field(pattern=r"^\d+\.\d+\.\d+$")
    description: str = Field(min_length=1)
    goals: list[str] = Field(min_length=1)
    instructions: list[InstructionSection] = Field(min_length=1)
    allowed_capabilities: list[str] = Field(min_length=1)
    denied_capabilities: list[str] = Field(default_factory=list)
    output_schema: str  # key of outputs.OUTPUT_SCHEMAS
    completion_criteria: list[str] = Field(min_length=1)
    model_tier_hint: ModelTier
    skills: list[str] = Field(default_factory=list)
    required_skills: list[str] = Field(default_factory=list)
    hooks_profile: HookProfile = "standard"
    side_effect_ceiling: SideEffect
    memory_profile: str = ""
    sandbox_profile: SandboxProfile = "dev-build"

    @field_validator("allowed_capabilities", "denied_capabilities")
    @classmethod
    def _cap_syntax(cls, v: list[str]) -> list[str]:
        bad = [c for c in v if not CAPABILITY_RE.match(c)]
        if bad:
            raise ValueError(f"invalid capability id(s) {bad}")
        return v

    @model_validator(mode="after")
    def _invariants(self) -> RoleDefinition:
        ids = [s.id for s in self.instructions]
        if len(ids) != len(set(ids)):
            raise ValueError("duplicate instruction section id")
        if not any(s.ownership == "code" for s in self.instructions):
            raise ValueError("at least one code-owned instruction section is required")
        both = set(self.allowed_capabilities) & set(self.denied_capabilities)
        if both:
            raise ValueError(f"capabilities both allowed and denied: {sorted(both)}")
        if self.output_schema not in OUTPUT_SCHEMAS:
            raise ValueError(f"unknown output schema {self.output_schema}")
        if self.role in NON_WRITING_ROLES:
            writers = [c for c in self.effective_capabilities() if (m := mapping_for(c)) is not None and m.writes]
            if writers:
                raise ValueError(f"{self.role.value} is read-only and cannot hold writing capabilities {writers}")
            if at_least(self.side_effect_ceiling, SideEffect.SE1):
                raise ValueError(f"{self.role.value} is read-only; side-effect ceiling must be SE0")
            if self.sandbox_profile != "readonly-analysis":
                raise ValueError(f"{self.role.value} must run in the readonly-analysis sandbox")
        return self

    # -- derived
    def effective_capabilities(self) -> list[str]:
        return effective(self.allowed_capabilities, self.denied_capabilities)

    def denied_expanded(self) -> list[str]:
        return expand_all(self.denied_capabilities)

    def can_write(self) -> bool:
        return any((m := mapping_for(c)) is not None and m.writes for c in self.effective_capabilities())

    def needs_network(self) -> bool:
        return any((m := mapping_for(c)) is not None and m.network for c in self.effective_capabilities())

    def ordered_sections(self) -> list[InstructionSection]:
        return [*(s for s in self.instructions if s.ownership == "code"),
                *(s for s in self.instructions if s.ownership == "configurable")]

    def output_schema_ref(self) -> str:
        return SCHEMA_PREFIX + self.output_schema

    def output_json_schema(self) -> dict[str, object]:
        return OUTPUT_SCHEMAS[self.output_schema].model_json_schema()

    def digest(self) -> str:
        return hashlib.sha256(json.dumps(self.model_dump(mode="json"), sort_keys=True).encode()).hexdigest()


# ====================================================================================== Markdown/JSON sources
CapabilityId = Annotated[str, StringConstraints(pattern=CAPABILITY_RE.pattern)]
ROLE_SCHEMA_ID = "https://msn.dev/schemas/agents/role.schema.json"


#: a skill id: built-in `<skill>` or a tenant / plugin skill `<marketplace>/<skill>`
SKILL_ID_PATTERN = r"^[a-z0-9][a-z0-9._-]{0,62}(?:/[a-z0-9][a-z0-9._-]{0,62})?$"


class RoleMetadata(BaseModel):
    """Typed metadata of a role: `agents/roles/<role>.json` (schema `agents/schema/role.schema.json`, generated from
    this model by `python -m msn_ai.schemas write`). The prose lives next to it in `agents/roles/<role>.md`."""

    model_config = ConfigDict(extra="forbid", populate_by_name=True, title="MSN agent role metadata")

    schema_ref: str | None = Field(default=None, alias="$schema")
    role: AgentRole
    version: str = Field(pattern=r"^\d+\.\d+\.\d+$")
    model_tier_hint: ModelTier
    side_effect_ceiling: SideEffect
    hooks_profile: HookProfile = "standard"
    sandbox_profile: SandboxProfile = "dev-build"
    memory_profile: str = Field(default="", pattern=r"^$|^[a-z][a-z0-9_-]*\.[a-z0-9_-]+@\d+$")
    shared_sections: list[str] = Field(default_factory=list, description="agents/shared/<name>.md, prepended in order")
    allowed_capabilities: list[CapabilityId] = Field(min_length=1)
    denied_capabilities: list[CapabilityId] = Field(default_factory=list)
    output_schema: str = Field(json_schema_extra={"enum": sorted(OUTPUT_SCHEMAS)})  # type: ignore[dict-item]
    skills: list[str] = Field(default_factory=list, description="agents/skills/<skill>.md")
    required_skills: list[Annotated[str, StringConstraints(pattern=SKILL_ID_PATTERN)]] = Field(
        default_factory=list, description="tenant skills (e.g. an imported plugin's <marketplace>/<skill>) this role MUST "
        "receive: always in its context once active; a task of the role does not start while one is not active")

    @field_validator("role")
    @classmethod
    def _llm_role(cls, v: AgentRole) -> AgentRole:
        if v is AgentRole.ORCHESTRATOR:
            raise ValueError("the orchestrator is not an LLM agent and has no role definition")
        return v


def role_json_schema() -> dict[str, Any]:
    schema = RoleMetadata.model_json_schema(by_alias=True)
    return {"$schema": "https://json-schema.org/draft/2020-12/schema", "$id": ROLE_SCHEMA_ID, **schema}


def load_role(name: str, root: Path | None = None) -> RoleDefinition:
    """`agents/roles/<name>.json` (JSON Schema + Pydantic) + `<name>.md` (prose) + shared sections → RoleDefinition."""
    root = root or agents_dir()
    raw = load_role_metadata(name, root)
    json_path = root / "roles" / f"{name}.json"
    md_path = root / "roles" / f"{name}.md"
    try:
        validate_json(raw, role_json_schema(), str(json_path))
        meta = RoleMetadata.model_validate(raw)
    except ValidationError as e:
        raise AgentSourceError(f"{json_path}: {e}") from None
    if meta.role.value != name:
        raise AgentSourceError(f"{json_path}: role {meta.role.value!r} does not match the file name")
    missing = [s for s in meta.skills if s not in load_skills(root)]
    if missing:
        raise AgentSourceError(f"{json_path}: unknown skill(s) {missing} (expected agents/skills/<skill>.md)")
    prose = parse_role_markdown(md_path.read_text(encoding="utf-8"), md_path)
    shared = [load_shared_section(s, root) for s in meta.shared_sections]
    data = {**meta.model_dump(exclude={"schema_ref", "shared_sections"}), **prose,
            "instructions": [*shared, *prose["instructions"]]}
    try:
        return RoleDefinition.model_validate(data)
    except ValidationError as e:
        raise AgentSourceError(f"{md_path} + {json_path.name}: {e}") from None


def load_roles(root: Path | None = None) -> dict[AgentRole, RoleDefinition]:
    root = root or agents_dir()
    roles = [load_role(name, root) for name in role_files(root)]
    order = list(AgentRole)
    return {d.role: d for d in sorted(roles, key=lambda d: order.index(d.role))}


#: The catalogue, loaded once from the repo `agents/` directory (MSN_AGENTS_DIR overrides discovery).
ROLES: dict[AgentRole, RoleDefinition] = load_roles()


def role_definition(role: AgentRole) -> RoleDefinition:
    """The orchestrator is not an LLM agent (Temporal + LangGraph), so it has no role definition."""
    try:
        return ROLES[role]
    except KeyError:
        raise KeyError(f"no agent role definition for {role.value}") from None


# ====================================================================================== overlays
class RoleOverlay(BaseModel):
    """Tenant/project overlay: may edit configurable sections, add sections/goals/criteria/skills and TIGHTEN
    capabilities. Never touches code-owned sections, grants capabilities or raises the side-effect ceiling."""

    overlay_id: str
    sections: dict[str, str] = Field(default_factory=dict)  # section id → new body (configurable only)
    add_sections: list[InstructionSection] = Field(default_factory=list)
    add_goals: list[str] = Field(default_factory=list)
    add_completion_criteria: list[str] = Field(default_factory=list)
    add_skills: list[str] = Field(default_factory=list)
    add_denied_capabilities: list[str] = Field(default_factory=list)
    add_allowed_capabilities: list[str] = Field(default_factory=list)  # always rejected (clear error)
    model_tier_hint: ModelTier | None = None
    hooks_profile: HookProfile | None = None
    side_effect_ceiling: SideEffect | None = None


class OverlayDenied(PermissionError):
    pass


def _uniq(xs: list[str]) -> list[str]:
    return list(dict.fromkeys(xs))


_PROFILE_RANK = {"minimal": 0, "standard": 1, "strict": 2}


def apply_overlay(d: RoleDefinition, o: RoleOverlay) -> RoleDefinition:
    def fail(msg: str) -> OverlayDenied:
        return OverlayDenied(f"overlay {o.overlay_id}: {msg}")

    if o.add_allowed_capabilities:
        raise fail(f"overlays cannot grant capabilities ({', '.join(o.add_allowed_capabilities)})")
    if o.side_effect_ceiling and not at_least(d.side_effect_ceiling, o.side_effect_ceiling):
        raise fail(f"cannot raise side-effect ceiling above {d.side_effect_ceiling.value}")
    if o.hooks_profile and _PROFILE_RANK[o.hooks_profile] < _PROFILE_RANK[d.hooks_profile]:
        raise fail(f"cannot weaken hooks profile below {d.hooks_profile}")
    sections = [s.model_copy() for s in d.instructions]
    for sid, body in o.sections.items():
        target = next((s for s in sections if s.id == sid), None)
        if target is None:
            raise fail(f"section {sid} does not exist (use add_sections)")
        if target.ownership == "code":
            raise fail(f"section {sid} is code-owned and cannot be overridden")
        target.body = body
    for add in o.add_sections:
        if any(s.id == add.id for s in sections):
            raise fail(f"section {add.id} already exists")
        sections.append(add.model_copy(update={"ownership": "configurable"}))
    denied_add = list(o.add_denied_capabilities)
    return RoleDefinition.model_validate({
        **d.model_dump(),
        "instructions": [s.model_dump() for s in sections],
        "goals": _uniq([*d.goals, *o.add_goals]),
        "completion_criteria": _uniq([*d.completion_criteria, *o.add_completion_criteria]),
        "skills": _uniq([*d.skills, *o.add_skills]),
        "allowed_capabilities": [c for c in d.allowed_capabilities if c not in denied_add],
        "denied_capabilities": _uniq([*d.denied_capabilities, *denied_add]),
        "model_tier_hint": o.model_tier_hint or d.model_tier_hint,
        "hooks_profile": o.hooks_profile or d.hooks_profile,
        "side_effect_ceiling": o.side_effect_ceiling or d.side_effect_ceiling,
    })
