"""Context templates (docs/modules/context-models.md): WHICH sources an agent role receives for a task type, and for
each source its priority, token budget, ranking/compression strategy and freshness rules.

Templates are versioned JSON documents validated by the `ContextTemplate` model (single source of truth; the committed
JSON Schema `data/schema/context-template.schema.json` is generated from it):

- defaults: `data/context-templates/<agent_role>.<task_type>.json` (reviewed like code, shipped with the repo);
- tenant overrides: `ctx.templates` rows (migration 0021), written by the platform BFF; exactly one active version per
  (tenant, template id).

Resolution for (tenant, role, task type): tenant `role.task_type` → default `role.task_type` → tenant `role.default`
→ default `role.default` → none (the engine then uses its built-in profile, `template_source = none`).

A template maps onto the Context Engine's slots: `policy` + `role` are SYSTEM slots (always included; the template
only sizes them through `system_share`); every other slot belongs to exactly one template source.
"""
from __future__ import annotations

import logging
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from msn_ai.core.vocabulary import AgentRole
from msn_ai.memory.types import MemoryDomain

from .profiles import DEFAULT_PROFILES, SLOTS, ContextProfile, ProfileName, SlotName

log = logging.getLogger(__name__)

SourceName = Literal["requirement", "architecture", "code", "conventions", "memory", "failures", "docs", "tool_results",
                     "knowledge"]
SOURCES: tuple[SourceName, ...] = ("requirement", "architecture", "code", "conventions", "memory", "failures", "docs",
                                   "tool_results", "knowledge")
#: SDLC knowledge domains (msn_ai.knowledge.kb.domains.SdlcDomain; knowledge.domains in migration 0050)
KnowledgeDomainName = Literal["business", "requirement", "product", "architecture", "design", "technical", "codebase",
                              "data", "testing", "security", "devops", "operational"]
#: template source → engine slots (with the fraction of the source share each slot receives)
SOURCE_SLOTS: dict[SourceName, tuple[tuple[SlotName, float], ...]] = {
    "requirement": (("task", 1.0),),
    "architecture": (("graph", 1.0),),
    "code": (("code", 1.0),),
    "conventions": (("rules", 0.5), ("project", 0.5)),
    "memory": (("memory", 1.0),),
    "failures": (("memory", 1.0),),
    "docs": (("skills", 0.4), ("references", 0.6)),
    "tool_results": (("tools", 1.0),),
    "knowledge": (("knowledge", 1.0),),
}
SYSTEM_SLOTS: tuple[SlotName, ...] = ("policy", "role")
#: memory domains attributed to the `failures` source unless the template says otherwise
DEFAULT_FAILURE_DOMAINS: tuple[MemoryDomain, ...] = (MemoryDomain.FAILURE, MemoryDomain.NEGATIVE)
Ranking = Literal["score", "recency", "authority", "position"]
Compression = Literal["none", "truncate", "summarize", "digest"]
TemplateSource = Literal["default", "tenant", "draft", "none"]
SCHEMA = "context-template"
SUBDIR = "context-templates"
_ID_RE = r"^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$"
_TASK_TYPE_RE = r"^[a-z][a-z0-9_-]*$"


class _M(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class Freshness(_M):
    """Freshness rules: an item failing one is dropped (reason `stale`) unless it is required."""

    #: memory items whose `valid_from` is older than this many days (relative to `as_of`/now) are stale
    max_age_days: int | None = Field(default=None, ge=1, le=3650)
    #: tool results older than this many turns are stale (0 = only the current turn)
    max_turn_age: int | None = Field(default=None, ge=0, le=1000)
    #: memory lifecycle statuses that are never injected for this source (e.g. `observed` = not yet validated)
    exclude_statuses: tuple[Literal["candidate", "observed", "validated", "approved", "superseded"], ...] = ()
    #: items without a version pin (code/docs/graph) are dropped
    require_version: bool = False


class SourceRule(_M):
    source: SourceName
    enabled: bool = True
    #: required sources must yield ≥1 item; required items are never dropped (budget errors escalate instead)
    required: bool = False
    #: 1..100, higher = served first when budget is redistributed and cut last when it is short; unique per template
    priority: int = Field(ge=1, le=100)
    #: fraction of the context budget (after the response reserve) reserved for this source
    budget_share: float = Field(ge=0, le=1)
    #: hard cap in tokens (applied after the share)
    max_tokens: int | None = Field(default=None, ge=1)
    max_items: int | None = Field(default=None, ge=1, le=500)
    #: abstention threshold: candidates scoring below are dropped (reason `abstention`)
    min_score: float = Field(default=0.0, ge=0, le=1)
    ranking: Ranking = "score"
    compression: Compression = "truncate"
    freshness: Freshness = Freshness()
    #: memory/failures only: memory domains attributed to this source (empty on `memory` = every non-failure domain)
    memory_types: tuple[MemoryDomain, ...] = ()
    #: knowledge only: SDLC domains this task type needs. Always intersected with the domains the agent role may read
    #: (knowledge.role_domain_access — least privilege); empty = every domain the role may read (just-in-time context)
    knowledge_domains: tuple[KnowledgeDomainName, ...] = ()
    #: knowledge only: also inject knowledge items that are not approved yet (draft / proposed). Ingested documents
    #: carry no approval status and are always eligible.
    include_unapproved: bool = False


class ContextTemplate(_M):
    template_id: str = Field(pattern=_ID_RE, description="<agent_role>.<task_type>")
    version: int = Field(ge=1)
    agent_role: AgentRole
    task_type: str = Field(pattern=_TASK_TYPE_RE, max_length=40)
    title: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=2000)
    #: base engine profile (graph depth, tool digest windows, over-fetch…); shares come from the template
    profile: ProfileName = "standard"
    #: default token budget when the caller gives none
    token_budget: int = Field(ge=1024, le=2_000_000)
    #: response reserve share (docs/03 §11 "reserve response")
    reserve_share: float = Field(ge=0.05, le=0.5)
    #: share of the post-reserve budget for policy + role (system slots, always included)
    system_share: float = Field(ge=0.02, le=0.4)
    sources: tuple[SourceRule, ...] = Field(min_length=1)

    @model_validator(mode="after")
    def _rules(self) -> ContextTemplate:
        errors = template_errors(self)
        if errors:
            raise ValueError("; ".join(errors))
        return self

    def rule(self, source: SourceName) -> SourceRule | None:
        return next((r for r in self.sources if r.source == source), None)

    def enabled_rules(self) -> list[SourceRule]:
        return sorted((r for r in self.sources if r.enabled), key=lambda r: -r.priority)


def template_errors(t: ContextTemplate) -> list[str]:
    """Semantic validation (shape is checked by the model). Mirrored by the platform's zod schema."""
    errs: list[str] = []
    if t.template_id != f"{t.agent_role.value}.{t.task_type}":
        errs.append(f"template_id must be '{t.agent_role.value}.{t.task_type}' (agent_role.task_type)")
    seen: set[str] = set()
    prios: set[int] = set()
    for r in t.sources:
        if r.source in seen:
            errs.append(f"source '{r.source}' is declared more than once")
        seen.add(r.source)
        if r.enabled:
            if r.priority in prios:
                errs.append(f"priority {r.priority} is used by more than one enabled source (priorities must be unique)")
            prios.add(r.priority)
            if r.budget_share <= 0:
                errs.append(f"enabled source '{r.source}' needs budget_share > 0")
        elif r.required:
            errs.append(f"source '{r.source}' cannot be both disabled and required")
        if r.memory_types and r.source not in ("memory", "failures"):
            errs.append(f"memory_types is only allowed on the memory and failures sources (got '{r.source}')")
        if (r.knowledge_domains or r.include_unapproved) and r.source != "knowledge":
            errs.append(f"knowledge_domains / include_unapproved are only allowed on the knowledge source (got '{r.source}')")
        if r.compression == "digest" and r.source != "tool_results":
            errs.append(f"compression 'digest' is only supported for tool_results (got '{r.source}')")
        if r.freshness.max_turn_age is not None and r.source != "tool_results":
            errs.append(f"freshness.max_turn_age only applies to tool_results (got '{r.source}')")
        if (r.freshness.max_age_days is not None or r.freshness.exclude_statuses) and r.source not in ("memory", "failures"):
            errs.append(f"freshness.max_age_days / exclude_statuses only apply to memory and failures (got '{r.source}')")
    req = t.rule("requirement")
    if req is None or not req.enabled or not req.required:
        errs.append("the requirement source (task contract + acceptance criteria) must be present, enabled and required")
    elif req.compression != "none":
        errs.append("the requirement source cannot be compressed (compression must be 'none')")
    mem, fail = t.rule("memory"), t.rule("failures")
    if mem and fail and set(mem.memory_types) & set(fail.memory_types):
        errs.append("memory and failures cannot claim the same memory_types")
    total = t.system_share + sum(r.budget_share for r in t.sources if r.enabled)
    if total > 1.0 + 1e-9:
        errs.append(f"system_share + enabled budget shares = {total:.3f} > 1.0")
    return errs


def validate_template(doc: dict[str, Any]) -> tuple[ContextTemplate | None, list[str]]:
    """JSON document → (template, errors). Never raises for bad input."""
    body = {k: v for k, v in doc.items() if k != "$schema"}
    try:
        return ContextTemplate.model_validate(body), []
    except ValidationError as e:
        out: list[str] = []
        for err in e.errors():
            loc = ".".join(str(x) for x in err["loc"]) or "<root>"
            msg = str(err["msg"]).removeprefix("Value error, ")
            out.extend(f"{loc}: {m}" if loc != "<root>" else m for m in msg.split("; "))
        return None, out


# ---------------------------------------------------------------- template → engine profile
def derived_profile(t: ContextTemplate, base: ContextProfile | None = None) -> ContextProfile:
    """Engine profile whose slot shares come from the template (disabled sources get 0)."""
    b = base or DEFAULT_PROFILES[t.profile]
    shares: dict[SlotName, float] = {s: 0.0 for s in SLOTS}
    shares["policy"] = t.system_share * 0.6
    shares["role"] = t.system_share * 0.4
    for r in t.sources:
        if not r.enabled:
            continue
        for slot, frac in SOURCE_SLOTS[r.source]:
            shares[slot] += r.budget_share * frac
    return b.model_copy(update={"shares": shares, "reserve_share": t.reserve_share})


def slot_priority(t: ContextTemplate) -> tuple[SlotName, ...]:
    """Surplus/cut order: system slots first, then the slots of enabled sources by priority, then slots of sources the
    template does not mention, disabled last."""
    out: list[SlotName] = list(SYSTEM_SLOTS)
    for r in t.enabled_rules():
        for slot, _ in SOURCE_SLOTS[r.source]:
            if slot not in out:
                out.append(slot)
    disabled = [slot for x in t.sources if not x.enabled for slot, _ in SOURCE_SLOTS[x.source]]
    out += [s for s in SLOTS if s not in out and s not in disabled]
    out += [s for s in disabled if s not in out]
    return tuple(dict.fromkeys(out))


def source_of(slot: str, domain: str | None, t: ContextTemplate | None) -> str:
    """Template source an item belongs to (`system` for policy/role)."""
    if slot in SYSTEM_SLOTS:
        return "system"
    if slot == "memory":
        fail = t.rule("failures") if t else None
        fail_domains = {d.value for d in (fail.memory_types if fail and fail.memory_types else DEFAULT_FAILURE_DOMAINS)}
        return "failures" if domain in fail_domains else "memory"
    for src, slots in SOURCE_SLOTS.items():
        if any(s == slot for s, _ in slots):
            return src
    return "other"


# ---------------------------------------------------------------- defaults (data/context-templates) + registry
def load_default_templates(root: Path | None = None) -> dict[str, ContextTemplate]:
    from msn_ai.core.data import load_records

    return {t.template_id: t for t in load_records(SUBDIR, ContextTemplate, SCHEMA, key=lambda t: t.template_id, root=root)}


def task_type_from(memory_profile: str | None, explicit: str | None = None) -> str:
    """Task type: explicit, else the `<role>.<task_type>[@v]` memory profile suffix, else `default`."""
    import re

    if explicit and re.match(_TASK_TYPE_RE, explicit):
        return explicit
    if memory_profile:
        head = memory_profile.split("@", 1)[0]
        if "." in head:
            tt = head.split(".", 1)[1]
            if re.match(_TASK_TYPE_RE, tt):
                return tt
    return "default"


class ResolvedTemplate(BaseModel):
    model_config = ConfigDict(frozen=True)
    template: ContextTemplate
    source: TemplateSource


class TemplateStore(Protocol):
    """Tenant overrides (active version) — `ctx.templates`."""

    def active(self, tenant_id: str, template_id: str) -> ContextTemplate | None: ...


class InMemoryTemplateStore:
    def __init__(self) -> None:
        self.rows: dict[tuple[str, str], ContextTemplate] = {}

    def put(self, tenant_id: str, t: ContextTemplate) -> None:
        self.rows[(tenant_id, t.template_id)] = t

    def active(self, tenant_id: str, template_id: str) -> ContextTemplate | None:
        return self.rows.get((tenant_id, template_id))


class PgTemplateStore:
    """Reads the active tenant override under RLS (`app.tenant_id`, role aeip_app); invalid documents are ignored
    (logged) so a bad row can never break context assembly — the default template applies instead."""

    def __init__(self, conn_pool: Any = None, ttl_s: float = 30.0, clock: Callable[[], float] = time.monotonic) -> None:
        self._pool = conn_pool
        self._ttl = ttl_s
        self._clock = clock
        self._cache: dict[tuple[str, str], tuple[float, ContextTemplate | None]] = {}

    def invalidate(self, tenant_id: str | None = None) -> None:
        self._cache = {k: v for k, v in self._cache.items() if tenant_id is not None and k[0] != tenant_id}

    def active(self, tenant_id: str, template_id: str) -> ContextTemplate | None:
        key = (tenant_id, template_id)
        hit = self._cache.get(key)
        now = self._clock()
        if hit and now - hit[0] < self._ttl:
            return hit[1]
        from msn_ai.core.db import tenant_tx

        t: ContextTemplate | None = None
        with tenant_tx(tenant_id, self._pool) as conn:
            row = conn.execute("SELECT doc, version FROM ctx.templates WHERE template_id = %s AND status = 'active'",
                               (template_id,)).fetchone()
        if row:
            doc = row["doc"] if isinstance(row, dict) else row[0]
            parsed, errors = validate_template(dict(doc))
            if parsed is None:
                log.error("ignoring invalid active context template %s for tenant %s: %s", template_id, tenant_id,
                          "; ".join(errors[:5]))
            else:
                t = parsed
        self._cache[key] = (now, t)
        return t


class TemplateRegistry:
    def __init__(self, defaults: dict[str, ContextTemplate], store: TemplateStore | None = None) -> None:
        self.defaults = defaults
        self.store = store

    def resolve(self, tenant_id: str, role: AgentRole | str, task_type: str) -> ResolvedTemplate | None:
        r = role.value if isinstance(role, AgentRole) else role
        for tid in dict.fromkeys((f"{r}.{task_type}", f"{r}.default")):
            if self.store is not None:
                try:
                    t = self.store.active(tenant_id, tid)
                except Exception as e:  # noqa: BLE001 - the store is optional; defaults keep context assembly working
                    log.warning("context template store unavailable (%s); using defaults", e)
                    t = None
                if t is not None:
                    return ResolvedTemplate(template=t, source="tenant")
            d = self.defaults.get(tid)
            if d is not None:
                return ResolvedTemplate(template=d, source="default")
        return None
