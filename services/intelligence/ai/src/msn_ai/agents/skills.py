"""Skill registry: management and runtime integration of agent skills (docs/03 §11 M7, docs/07 procedural memory).

Sources
  * built-in skills: `agents/skills/<id>.md` (platform-owned, version from the optional `msn:skill` marker); the default
    role → skill assignment is `skills` in `agents/roles/<role>.json`.
  * tenant skills: versioned documents in `agents.skills` (immutable once written; `draft → active → deprecated`, at
    most one active version per tenant and id). An active tenant version of a built-in id shadows the built-in one;
    deprecating it falls back to the built-in skill.
  * tenant role bindings: `agents.role_skill_bindings` stores, per role, the skills ADDED to and REMOVED from the role
    default (append-only versions; the latest one is in effect), so platform updates of the defaults still flow in.

Runtime
  * `SkillContextSources` wraps any `ContextSources` and supplies the role's effective skills to the context engine as
    `SkillEntry` (summary = router entry, always loaded) + one `SkillReference` per skill (the body, loaded only when
    routed by keywords / touched paths) — progressive disclosure.
  * `skill_docs()` feeds the vendor compilers (`.claude/skills/<id>/SKILL.md`, generic prompts) for a tenant.

Guards
  * Skill text is injected as APPROVED instructions, so only active versions are used, creation needs lead/admin,
    activation needs admin/approver and — when `four_eyes` is on (every env except local/dev/test) — a different
    principal than the author.
  * The summary is capped (`MAX_SUMMARY_CHARS`) well below the engine's 2k-token skill-entry cap, so a stored skill can
    never make context assembly fail; a failing store falls back to the built-in catalogue (logged), never to nothing.
"""
from __future__ import annotations

import logging
import re
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field, field_validator

from msn_ai.context.types import SkillEntry, SkillReference, SkillTriggers
from msn_ai.core.vocabulary import AgentRole

from .roles import ROLES, RoleDefinition
from .sources import SkillDoc, agents_dir, load_skills

log = logging.getLogger("msn_ai.agents.skills")

SKILL_ID_RE = re.compile(r"^[a-z][a-z0-9-]{1,62}(/[a-z0-9][a-z0-9-]{0,62})?$")
SEMVER_RE = re.compile(r"^\d+\.\d+\.\d+$")
MAX_SUMMARY_CHARS = 1000   # ≤ ~1k tokens with any tokenizer; engine cap is 2k tokens per skill entry
MAX_BODY_CHARS = 100_000  # DB CHECK agents.skills.body (migration 0064); routed references are budget-trimmed
MAX_TRIGGERS = 20
SkillStatus = Literal["draft", "active", "deprecated"]
SkillSource = Literal["builtin", "tenant"]
#: change_note prefix of a version created from a consolidation SkillProposal (ECC instinct → skill evolution).
#: Such versions are adopted only through Loop C (held-out benchmark, sealed evaluator; docs/00 §4 invariant 9).
LEARNED_MARKER = "learned:"
LLM_ROLES: tuple[AgentRole, ...] = tuple(r for r in AgentRole if r is not AgentRole.ORCHESTRATOR)


class SkillError(ValueError):
    """Rejected skill operation; `code` maps to HTTP (BAD_INPUT 400, FORBIDDEN 403, NOT_FOUND 404, CONFLICT 409)."""

    def __init__(self, code: Literal["BAD_INPUT", "FORBIDDEN", "NOT_FOUND", "CONFLICT"], message: str) -> None:
        super().__init__(message)
        self.code = code


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _semver(v: str) -> tuple[int, int, int]:
    a, b, c = (int(x) for x in v.split("."))
    return a, b, c


# ====================================================================================== models
class SkillVersion(BaseModel):
    model_config = ConfigDict(extra="forbid")
    skill_id: str
    version: str
    title: str
    summary: str
    body: str = ""
    keywords: list[str] = Field(default_factory=list)
    paths: list[str] = Field(default_factory=list)
    status: SkillStatus
    source: SkillSource
    change_note: str = ""
    created_by: str = "platform"
    created_at: str = ""
    activated_by: str | None = None
    activated_at: str | None = None

    @classmethod
    def from_doc(cls, d: SkillDoc) -> SkillVersion:
        return cls(skill_id=d.skill_id, version=d.version, title=d.title, summary=d.summary, body=d.body,
                   keywords=list(d.keywords), paths=list(d.paths), status="active", source="builtin")

    def to_doc(self) -> SkillDoc:
        return SkillDoc(self.skill_id, self.title, self.summary, self.body, Path(f"skill://{self.skill_id}"),
                        self.version, tuple(self.keywords), tuple(self.paths))

    def context_entry(self, role: AgentRole) -> SkillEntry:
        refs: list[SkillReference] = []
        if self.body.strip():
            # No declared trigger → the title routes it (e.g. "Threat modeling" mentioned in the task).
            triggers = SkillTriggers(keywords=self.keywords or ([] if self.paths else [self.title]), paths=self.paths)
            refs.append(SkillReference(ref=f"skill://{self.skill_id}@{self.version}/guidance", text=self.body,
                                       version=self.version, triggers=triggers))
        return SkillEntry(skill_id=self.skill_id, version=self.version, summary=f"{self.title}: {self.summary}",
                          roles=[role], references=refs)


class NewSkillVersion(BaseModel):
    """Input of `create_version` (the console form / `POST /v1/skills`)."""

    model_config = ConfigDict(extra="forbid")
    skill_id: str
    version: str | None = None   # default: next minor of the latest known version (or 1.0.0)
    title: str = Field(min_length=1, max_length=120)
    summary: str = Field(min_length=1, max_length=MAX_SUMMARY_CHARS)
    body: str = Field(default="", max_length=MAX_BODY_CHARS)
    keywords: list[str] = Field(default_factory=list, max_length=MAX_TRIGGERS)
    paths: list[str] = Field(default_factory=list, max_length=MAX_TRIGGERS)
    change_note: str = Field(default="", max_length=500)

    @field_validator("skill_id")
    @classmethod
    def _id(cls, v: str) -> str:
        if not SKILL_ID_RE.match(v):
            raise ValueError("skill_id must match ^[a-z][a-z0-9-]+(/[a-z0-9][a-z0-9-]*)?$")
        return v

    @field_validator("version")
    @classmethod
    def _ver(cls, v: str | None) -> str | None:
        if v is not None and not SEMVER_RE.match(v):
            raise ValueError("version must be semver x.y.z")
        return v

    @field_validator("title", "summary")
    @classmethod
    def _one_block(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("must not be blank")
        return v

    @field_validator("keywords", "paths")
    @classmethod
    def _clean(cls, v: list[str]) -> list[str]:
        out = [x.strip() for x in v if x.strip()]
        if any(len(x) > 200 or "," in x for x in out):
            raise ValueError("each trigger is ≤ 200 chars and contains no comma")
        return list(dict.fromkeys(out))


class RoleSkillBinding(BaseModel):
    """Tenant change of a role's skill set relative to the role default (`agents/roles/<role>.json`)."""

    model_config = ConfigDict(extra="forbid")
    role: AgentRole
    version: int = Field(ge=1)
    add: list[str] = Field(default_factory=list)
    remove: list[str] = Field(default_factory=list)
    updated_by: str
    updated_at: str


@dataclass(frozen=True)
class Actor:
    tenant_id: str
    principal: str
    roles: frozenset[str]


# ====================================================================================== store
class SkillStore(Protocol):
    def versions(self, tenant_id: str) -> list[SkillVersion]: ...
    def insert_version(self, tenant_id: str, v: SkillVersion) -> None: ...
    def set_status(self, tenant_id: str, skill_id: str, version: str, status: SkillStatus,
                   activated_by: str | None, activated_at: str | None) -> None: ...
    def bindings(self, tenant_id: str) -> dict[AgentRole, RoleSkillBinding]: ...
    def binding_history(self, tenant_id: str, role: AgentRole) -> list[RoleSkillBinding]: ...
    def insert_binding(self, tenant_id: str, b: RoleSkillBinding) -> None: ...


class InMemorySkillStore:
    def __init__(self) -> None:
        self._v: dict[str, dict[tuple[str, str], SkillVersion]] = {}
        self._b: dict[str, list[RoleSkillBinding]] = {}
        self._lock = threading.Lock()

    def versions(self, tenant_id: str) -> list[SkillVersion]:
        with self._lock:
            return [v.model_copy() for v in self._v.get(tenant_id, {}).values()]

    def insert_version(self, tenant_id: str, v: SkillVersion) -> None:
        with self._lock:
            rows = self._v.setdefault(tenant_id, {})
            if (v.skill_id, v.version) in rows:
                raise SkillError("CONFLICT", f"skill {v.skill_id}@{v.version} already exists")
            rows[(v.skill_id, v.version)] = v.model_copy()

    def set_status(self, tenant_id: str, skill_id: str, version: str, status: SkillStatus,
                   activated_by: str | None, activated_at: str | None) -> None:
        with self._lock:
            rows = self._v.get(tenant_id, {})
            row = rows.get((skill_id, version))
            if row is None:
                raise SkillError("NOT_FOUND", f"skill {skill_id}@{version} not found")
            if status == "active":  # at most one active version per id: the previous one is retired atomically
                for (sid, _), other in rows.items():
                    if sid == skill_id and other.status == "active":
                        other.status = "deprecated"
            row.status = status
            if activated_at is not None:
                row.activated_by, row.activated_at = activated_by, activated_at

    def bindings(self, tenant_id: str) -> dict[AgentRole, RoleSkillBinding]:
        with self._lock:
            out: dict[AgentRole, RoleSkillBinding] = {}
            for b in self._b.get(tenant_id, []):
                if b.role not in out or b.version > out[b.role].version:
                    out[b.role] = b.model_copy()
            return out

    def binding_history(self, tenant_id: str, role: AgentRole) -> list[RoleSkillBinding]:
        with self._lock:
            return sorted((b.model_copy() for b in self._b.get(tenant_id, []) if b.role == role),
                          key=lambda b: -b.version)

    def insert_binding(self, tenant_id: str, b: RoleSkillBinding) -> None:
        with self._lock:
            rows = self._b.setdefault(tenant_id, [])
            if any(x.role == b.role and x.version == b.version for x in rows):
                raise SkillError("CONFLICT", f"binding {b.role.value} v{b.version} already exists (concurrent edit)")
            rows.append(b.model_copy())


class PgSkillStore:
    """`agents.skills` + `agents.role_skill_bindings` under RLS (`app.tenant_id`, role aeip_app), migration 0023.
    Reads are cached per tenant for `ttl_s` (context assembly is hot); writes through this store invalidate it."""

    def __init__(self, conn_pool: Any = None, ttl_s: float = 30.0, clock: Callable[[], float] = time.monotonic) -> None:
        self._pool = conn_pool
        self._ttl = ttl_s
        self._clock = clock
        self._cache: dict[tuple[str, str], tuple[float, Any]] = {}

    def _tx(self, tenant_id: str) -> Any:
        from msn_ai.core.db import tenant_tx

        return tenant_tx(tenant_id, self._pool)

    def _cached(self, tenant_id: str, kind: str, load: Callable[[], Any]) -> Any:
        key = (tenant_id, kind)
        hit = self._cache.get(key)
        now = self._clock()
        if hit and now - hit[0] < self._ttl:
            return hit[1]
        val = load()
        self._cache[key] = (now, val)
        return val

    def invalidate(self, tenant_id: str) -> None:
        self._cache = {k: v for k, v in self._cache.items() if k[0] != tenant_id}

    @staticmethod
    def _row(r: Any) -> dict[str, Any]:
        return dict(r) if not isinstance(r, dict) else r

    def versions(self, tenant_id: str) -> list[SkillVersion]:
        def load() -> list[SkillVersion]:
            with self._tx(tenant_id) as conn:
                rows = conn.execute(
                    "SELECT skill_id, version, title, summary, body, keywords, paths, status, change_note, created_by, "
                    "created_at, activated_by, activated_at FROM agents.skills ORDER BY skill_id, created_at").fetchall()
            out = []
            for r in map(self._row, rows):
                out.append(SkillVersion(
                    skill_id=r["skill_id"], version=r["version"], title=r["title"], summary=r["summary"],
                    body=r["body"], keywords=list(r["keywords"] or []), paths=list(r["paths"] or []),
                    status=r["status"], source="tenant", change_note=r["change_note"], created_by=r["created_by"],
                    created_at=r["created_at"].isoformat(), activated_by=r["activated_by"],
                    activated_at=r["activated_at"].isoformat() if r["activated_at"] else None))
            return out

        return [v.model_copy() for v in self._cached(tenant_id, "versions", load)]

    def insert_version(self, tenant_id: str, v: SkillVersion) -> None:
        from psycopg import errors as pg_errors

        try:
            with self._tx(tenant_id) as conn:
                conn.execute(
                    "INSERT INTO agents.skills (tenant_id, skill_id, version, title, summary, body, keywords, paths, "
                    "status, change_note, created_by, created_at) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                    (tenant_id, v.skill_id, v.version, v.title, v.summary, v.body, v.keywords, v.paths, v.status,
                     v.change_note, v.created_by, v.created_at))
        except pg_errors.UniqueViolation:
            raise SkillError("CONFLICT", f"skill {v.skill_id}@{v.version} already exists") from None
        finally:
            self.invalidate(tenant_id)

    def set_status(self, tenant_id: str, skill_id: str, version: str, status: SkillStatus,
                   activated_by: str | None, activated_at: str | None) -> None:
        try:
            with self._tx(tenant_id) as conn:
                if status == "active":  # same transaction: retire the previous active version first (unique index)
                    conn.execute("UPDATE agents.skills SET status = 'deprecated' WHERE skill_id = %s AND "
                                 "status = 'active' AND version <> %s", (skill_id, version))
                if activated_at is not None:
                    cur = conn.execute("UPDATE agents.skills SET status = %s, activated_by = %s, activated_at = %s "
                                       "WHERE skill_id = %s AND version = %s",
                                       (status, activated_by, activated_at, skill_id, version))
                else:
                    cur = conn.execute("UPDATE agents.skills SET status = %s WHERE skill_id = %s AND version = %s",
                                       (status, skill_id, version))
                if cur.rowcount == 0:
                    raise SkillError("NOT_FOUND", f"skill {skill_id}@{version} not found")
        finally:
            self.invalidate(tenant_id)

    def _bindings_rows(self, tenant_id: str) -> list[RoleSkillBinding]:
        def load() -> list[RoleSkillBinding]:
            with self._tx(tenant_id) as conn:
                rows = conn.execute("SELECT role, version, add_skills, remove_skills, updated_by, updated_at "
                                    "FROM agents.role_skill_bindings ORDER BY role, version DESC").fetchall()
            return [RoleSkillBinding(role=AgentRole(r["role"]), version=r["version"], add=list(r["add_skills"] or []),
                                     remove=list(r["remove_skills"] or []), updated_by=r["updated_by"],
                                     updated_at=r["updated_at"].isoformat()) for r in map(self._row, rows)]

        return [b.model_copy() for b in self._cached(tenant_id, "bindings", load)]

    def bindings(self, tenant_id: str) -> dict[AgentRole, RoleSkillBinding]:
        out: dict[AgentRole, RoleSkillBinding] = {}
        for b in self._bindings_rows(tenant_id):
            out.setdefault(b.role, b)  # rows are ordered newest first per role
        return out

    def binding_history(self, tenant_id: str, role: AgentRole) -> list[RoleSkillBinding]:
        return [b for b in self._bindings_rows(tenant_id) if b.role == role]

    def insert_binding(self, tenant_id: str, b: RoleSkillBinding) -> None:
        from psycopg import errors as pg_errors

        try:
            with self._tx(tenant_id) as conn:
                conn.execute("INSERT INTO agents.role_skill_bindings (tenant_id, role, version, add_skills, "
                             "remove_skills, updated_by, updated_at) VALUES (%s,%s,%s,%s,%s,%s,%s)",
                             (tenant_id, b.role.value, b.version, b.add, b.remove, b.updated_by, b.updated_at))
        except pg_errors.UniqueViolation:
            raise SkillError("CONFLICT", f"binding {b.role.value} v{b.version} already exists (concurrent edit)") from None
        finally:
            self.invalidate(tenant_id)


# ====================================================================================== registry
class SkillView(BaseModel):
    """One skill id in the tenant catalogue: what is in effect, where it comes from, all tenant versions, and which
    roles currently use it."""

    skill_id: str
    effective: SkillVersion | None
    builtin: SkillVersion | None
    versions: list[SkillVersion]
    roles: list[AgentRole]
    default_roles: list[AgentRole]


class RoleSkillsView(BaseModel):
    role: AgentRole
    description: str
    default_skills: list[str]
    skills: list[str]            # effective, in order: defaults (minus removed) then added
    added: list[str]
    removed: list[str]
    binding_version: int         # 0 = never changed by the tenant
    updated_by: str | None
    updated_at: str | None


class SkillRegistry:
    def __init__(self, store: SkillStore | None = None, *, builtin: dict[str, SkillDoc] | None = None,
                 roles: dict[AgentRole, RoleDefinition] | None = None, four_eyes: bool = False,
                 clock: Callable[[], str] = _now,
                 adoption_check: Callable[[str, str, str], bool] | None = None, overlays: Any = None,
                 enforce_required: bool = False) -> None:
        self.store: SkillStore = store if store is not None else InMemorySkillStore()
        #: refuse the context of a role whose `required_skills` are not all active (the deployed service: on; library /
        #: test use: off — required skills are then still delivered whenever they are active)
        self.enforce_required = enforce_required
        #: (tenant, skill_id, version) → True when Loop C adopted exactly this learned version after a held-out
        #: evaluation. None ⇒ learned skills can never be activated (fail closed).
        self.adoption_check = adoption_check
        #: msn_ai.learning.adopted.LoopCAdoptions: ADOPTED `skill:<id>` append-section payloads (learning → Lessons)
        #: are appended to the skill body agents receive (`skills_for_role`). None ⇒ no overlay.
        self.overlays = overlays
        docs = builtin if builtin is not None else load_skills(agents_dir())
        self.builtin: dict[str, SkillVersion] = {k: SkillVersion.from_doc(d) for k, d in docs.items()}
        self.roles = roles if roles is not None else ROLES
        self.four_eyes = four_eyes
        self.clock = clock

    # ---------------------------------------------------------------- reads
    def _tenant_versions(self, tenant_id: str) -> list[SkillVersion]:
        return self.store.versions(tenant_id)

    def _effective_map(self, tenant_id: str, versions: list[SkillVersion] | None = None) -> dict[str, SkillVersion]:
        out = dict(self.builtin)
        for v in versions if versions is not None else self._tenant_versions(tenant_id):
            if v.status == "active":
                out[v.skill_id] = v
        return out

    def default_skills(self, role: AgentRole) -> list[str]:
        d = self.roles.get(role)
        return list(d.skills) if d is not None else []

    def required_skills(self, role: AgentRole) -> list[str]:
        """Skills the role MUST receive (`required_skills` in agents/roles/<role>.json, e.g. an imported plugin's skills):
        a tenant binding cannot remove them, and a task of the role does not start while one is not active."""
        d = self.roles.get(role)
        return list(d.required_skills) if d is not None else []

    def missing_required(self, tenant_id: str, role: AgentRole) -> list[str]:
        """Required skills of the role that are not active for the tenant (imported as drafts, deprecated, never imported)."""
        effective = self._effective_map(tenant_id)
        return [s for s in self.required_skills(role) if s not in effective]

    def _role_view(self, role: AgentRole, binding: RoleSkillBinding | None, effective: dict[str, SkillVersion]) -> RoleSkillsView:
        defaults = self.default_skills(role)
        add = binding.add if binding else []
        required = self.required_skills(role)
        remove = set(binding.remove if binding else []) - set(required)
        skills = [s for s in dict.fromkeys([*defaults, *required, *add]) if s not in remove and s in effective]
        d = self.roles.get(role)
        return RoleSkillsView(role=role, description=d.description if d else "", default_skills=defaults,
                              skills=skills, added=list(add), removed=sorted(remove),
                              binding_version=binding.version if binding else 0,
                              updated_by=binding.updated_by if binding else None,
                              updated_at=binding.updated_at if binding else None)

    def role_skills(self, tenant_id: str) -> list[RoleSkillsView]:
        effective = self._effective_map(tenant_id)
        bindings = self.store.bindings(tenant_id)
        return [self._role_view(r, bindings.get(r), effective) for r in LLM_ROLES if r in self.roles]

    def skills_for_role(self, tenant_id: str, role: AgentRole) -> list[SkillVersion]:
        """Effective, active skill versions of one role for a tenant (what the agent actually receives)."""
        effective = self._effective_map(tenant_id)
        view = self._role_view(role, self.store.bindings(tenant_id).get(role), effective)
        return [self._with_overlay(tenant_id, effective[s]) for s in view.skills]

    def _with_overlay(self, tenant_id: str, v: SkillVersion) -> SkillVersion:
        """Apply an ADOPTED Loop C append-section payload (`skill:<id>`) to the skill body; the version label carries
        the adoption version (`1.2.0+lc3`) so packages / digests change with an adoption and its rollback."""
        if self.overlays is None:
            return v
        try:
            ov = self.overlays.skill_appendix(tenant_id, v.skill_id)
        except Exception as e:  # noqa: BLE001 - overlay unavailable → the skill as stored
            log.warning("skill overlay unavailable for %s/%s: %s", tenant_id, v.skill_id, e)
            return v
        if ov is None:
            return v
        n, md = ov
        return v.model_copy(update={"body": f"{v.body.rstrip()}\n\n{md}".strip(), "version": f"{v.version}+lc{n}"})

    def catalog(self, tenant_id: str) -> list[SkillView]:
        versions = self._tenant_versions(tenant_id)
        effective = self._effective_map(tenant_id, versions)
        bindings = self.store.bindings(tenant_id)
        used: dict[str, list[AgentRole]] = {}
        defaults: dict[str, list[AgentRole]] = {}
        for r in LLM_ROLES:
            if r not in self.roles:
                continue
            for s in self._role_view(r, bindings.get(r), effective).skills:
                used.setdefault(s, []).append(r)
            for s in self.default_skills(r):
                defaults.setdefault(s, []).append(r)
        ids = sorted({*self.builtin, *(v.skill_id for v in versions)})
        out = []
        for sid in ids:
            own = sorted((v for v in versions if v.skill_id == sid), key=lambda v: _semver(v.version), reverse=True)
            out.append(SkillView(skill_id=sid, effective=effective.get(sid), builtin=self.builtin.get(sid),
                                 versions=own, roles=used.get(sid, []), default_roles=defaults.get(sid, [])))
        return out

    def get(self, tenant_id: str, skill_id: str) -> SkillView:
        view = next((s for s in self.catalog(tenant_id) if s.skill_id == skill_id), None)
        if view is None:
            raise SkillError("NOT_FOUND", f"skill {skill_id} not found")
        return view

    # ---------------------------------------------------------------- writes
    def _need(self, actor: Actor, *roles: str) -> None:
        if not actor.roles.intersection(roles):
            raise SkillError("FORBIDDEN", f"requires one of {', '.join(roles)}")

    def create_version(self, actor: Actor, req: NewSkillVersion) -> SkillVersion:
        """New immutable draft version. A tenant may create a new version of a built-in id (it then shadows the
        built-in skill once activated); the version must be greater than every existing version of the id."""
        self._need(actor, "lead", "admin")
        known = [v.version for v in self._tenant_versions(actor.tenant_id) if v.skill_id == req.skill_id]
        if req.skill_id in self.builtin:
            known.append(self.builtin[req.skill_id].version)
        latest = max(known, key=_semver) if known else None
        if req.version is None:
            version = "1.0.0" if latest is None else f"{_semver(latest)[0]}.{_semver(latest)[1] + 1}.0"
        else:
            version = req.version
            if latest is not None and _semver(version) <= _semver(latest):
                raise SkillError("CONFLICT", f"version {version} must be greater than {latest}")
        bad_globs = [p for p in req.paths if p.startswith("/") or ".." in p.split("/")]
        if bad_globs:
            raise SkillError("BAD_INPUT", f"path triggers must be repo-relative globs: {bad_globs}")
        v = SkillVersion(skill_id=req.skill_id, version=version, title=req.title, summary=req.summary,
                         body=req.body.strip(), keywords=req.keywords, paths=req.paths, status="draft",
                         source="tenant", change_note=req.change_note, created_by=actor.principal,
                         created_at=self.clock())
        self.store.insert_version(actor.tenant_id, v)
        return v

    def _version(self, tenant_id: str, skill_id: str, version: str) -> tuple[SkillVersion, list[SkillVersion]]:
        rows = [v for v in self._tenant_versions(tenant_id) if v.skill_id == skill_id]
        row = next((v for v in rows if v.version == version), None)
        if row is None:
            if skill_id in self.builtin and self.builtin[skill_id].version == version:
                raise SkillError("CONFLICT", f"{skill_id}@{version} is a built-in skill; manage it through role "
                                             "bindings or create a tenant version")
            raise SkillError("NOT_FOUND", f"skill {skill_id}@{version} not found")
        return row, rows

    def activate(self, actor: Actor, skill_id: str, version: str) -> SkillVersion:
        self._need(actor, "admin", "approver")
        row, _ = self._version(actor.tenant_id, skill_id, version)
        if row.status != "draft":
            raise SkillError("CONFLICT", f"only a draft can be activated ({skill_id}@{version} is {row.status})")
        if self.four_eyes and row.created_by == actor.principal:
            raise SkillError("FORBIDDEN", "four-eyes: a skill version must be activated by someone other than its author")
        if row.change_note.startswith(LEARNED_MARKER) and not (
                self.adoption_check is not None and self.adoption_check(actor.tenant_id, skill_id, version)):
            raise SkillError("FORBIDDEN", f"{skill_id}@{version} was learned from execution history: it is adopted only "
                                          "after a Loop C held-out evaluation and owner approval (candidate target "
                                          f"'{loop_c_target(skill_id)}')")
        at = self.clock()
        self.store.set_status(actor.tenant_id, skill_id, version, "active", actor.principal, at)
        return row.model_copy(update={"status": "active", "activated_by": actor.principal, "activated_at": at})

    def import_proposal(self, actor: Actor, proposal: Any, recorded: Any) -> SkillVersion:
        """Instinct → skill evolution: turn a consolidation `SkillProposal` into a DRAFT tenant skill version.

        `recorded` is the `memory.skills_index` row of that proposal (provenance proof): it must exist for the same
        tenant, skill id, version and signature and still be `proposed`. The draft carries its provenance in the change
        note and can only be activated after a Loop C adoption (see `activate`)."""
        self._need(actor, "lead", "admin")
        if proposal.tenant_id != actor.tenant_id:
            raise SkillError("FORBIDDEN", "a proposal is imported only into the tenant it was learned from")
        if (recorded is None or recorded.tenant_id != actor.tenant_id or recorded.skill_id != proposal.skill_id
                or recorded.version != proposal.version or recorded.signature != proposal.signature):
            raise SkillError("NOT_FOUND", f"no recorded consolidation proposal {proposal.skill_id}@{proposal.version}")
        if recorded.status != "proposed":
            raise SkillError("CONFLICT", f"proposal {proposal.skill_id}@{proposal.version} is {recorded.status}")
        paras = [b.strip() for b in re.split(r"\n\s*\n", proposal.body) if b.strip() and not b.strip().startswith("#")]
        summary = (paras[0] if paras else proposal.title)[:MAX_SUMMARY_CHARS]
        note = (f"{LEARNED_MARKER}proposal={proposal.proposal_id};memory={proposal.learning_memory_id};"
                f"episodes={len(proposal.source_episode_ids)};signature={proposal.signature}")[:500]
        version = proposal.version if SEMVER_RE.match(proposal.version or "") else None
        req = NewSkillVersion(skill_id=proposal.skill_id, version=version, title=proposal.title[:120],
                              summary=summary, body=proposal.body[:MAX_BODY_CHARS], keywords=[], paths=[],
                              change_note=note)
        return self.create_version(actor, req)

    def deprecate(self, actor: Actor, skill_id: str, version: str) -> SkillVersion:
        """Retire a tenant version (draft or active). Deprecating the active version falls back to the built-in skill
        of the same id, if any; otherwise the skill disappears from every role that uses it."""
        self._need(actor, "admin", "approver")
        row, _ = self._version(actor.tenant_id, skill_id, version)
        if row.status == "deprecated":
            return row
        self.store.set_status(actor.tenant_id, skill_id, version, "deprecated", None, None)
        return row.model_copy(update={"status": "deprecated"})

    def set_role_skills(self, actor: Actor, role: AgentRole, skills: list[str],
                        expected_version: int | None = None) -> RoleSkillsView:
        """Replace the role's effective skill list for the tenant. Stored as a diff against the role default; every
        skill must be in effect (built-in or an active tenant version). `expected_version` = optimistic locking."""
        self._need(actor, "lead", "admin")
        if role not in self.roles:
            raise SkillError("NOT_FOUND", f"no agent role {role.value}")
        wanted = list(dict.fromkeys(s.strip() for s in skills if s.strip()))
        effective = self._effective_map(actor.tenant_id)
        unknown = [s for s in wanted if s not in effective]
        if unknown:
            raise SkillError("BAD_INPUT", f"unknown or inactive skill(s) {unknown}")
        current = self.store.bindings(actor.tenant_id).get(role)
        cur_version = current.version if current else 0
        if expected_version is not None and expected_version != cur_version:
            raise SkillError("CONFLICT", f"role {role.value} skills changed (version {cur_version}, expected "
                                         f"{expected_version}); reload and retry")
        defaults = self.default_skills(role)
        b = RoleSkillBinding(role=role, version=cur_version + 1, add=[s for s in wanted if s not in defaults],
                             remove=[s for s in defaults if s not in wanted], updated_by=actor.principal,
                             updated_at=self.clock())
        self.store.insert_binding(actor.tenant_id, b)
        return self._role_view(role, b, effective)

    def reset_role_skills(self, actor: Actor, role: AgentRole) -> RoleSkillsView:
        return self.set_role_skills(actor, role, [s for s in self.default_skills(role)
                                                  if s in self._effective_map(actor.tenant_id)])

    # ---------------------------------------------------------------- runtime
    def context_entries(self, tenant_id: str, role: AgentRole) -> list[SkillEntry]:
        try:
            versions = self.skills_for_role(tenant_id, role)
        except Exception as e:  # noqa: BLE001 - the store is optional at runtime; built-in defaults keep agents working
            log.error("skill store unavailable for tenant %s (%s); using built-in skills for %s", tenant_id, e,
                      role.value)
            versions = [self.builtin[s] for s in self.default_skills(role) if s in self.builtin]
        return [v.context_entry(role) for v in versions]

    def skill_docs(self, tenant_id: str, roles: list[AgentRole]) -> dict[str, SkillDoc]:
        """Effective skill documents of the given roles (vendor compilers: `.claude/skills/…`, generic prompts)."""
        out: dict[str, SkillDoc] = {}
        for r in roles:
            for v in self.skills_for_role(tenant_id, r):
                out[v.skill_id] = v.to_doc()
        return out


def loop_c_target(skill_id: str) -> str:
    return f"skill:{skill_id}"


def loop_c_adoption_check(loop: Any) -> Callable[[str, str, str], bool]:
    """Adoption check backed by `msn_ai.evaluation.loop_c.LoopC`: the ACTIVE adoption of target `skill:<id>` must carry
    exactly this version (candidate payload {"skill_id", "version"})."""
    def check(tenant_id: str, skill_id: str, version: str) -> bool:
        payload = loop.active_payload(tenant_id, loop_c_target(skill_id))
        return bool(payload) and payload.get("skill_id") == skill_id and payload.get("version") == version

    return check


class SkillContextSources:
    """`ContextSources` decorator: the wrapped sources (policy, role, project, rules…) + the role's effective skills
    from the registry. Skills already supplied by the wrapped source win (same id).

    With `overlays` (msn_ai.learning.adopted.LoopCAdoptions), an ADOPTED `prompt:<role>` payload is appended to the role
    slot as an APPROVED role document (`loopc://prompt/<role>@v<n>`): prompt changes only reach agents through Loop C
    (shadow → sealed held-out → owner approval → adopt)."""

    def __init__(self, inner: Any, registry: SkillRegistry, overlays: Any = None) -> None:
        self.inner = inner
        self.registry = registry
        self.overlays = overlays if overlays is not None else getattr(registry, "overlays", None)

    def collect(self, *, actor: Any, role: AgentRole, contract: dict[str, Any]) -> Any:
        try:
            missing = self.registry.missing_required(actor.tenant_id, role) if self.registry.enforce_required else []
        except Exception as e:  # noqa: BLE001 - the store is optional at runtime: no tenant skills ⇒ every one missing
            log.error("skill store unavailable for tenant %s (%s)", actor.tenant_id, e)
            missing = self.registry.required_skills(role)
        if missing:
            from msn_ai.context.budget import ContextError
            raise ContextError("PLATFORM_BLOCKED", f"required skills of the {role.value} agent are not active: {', '.join(missing)}. "
                               "An admin activates them in Skills (console /skills; imported plugin skills start as drafts); "
                               "the task starts once they are active.")
        bundle = self.inner.collect(actor=actor, role=role, contract=contract)
        have = {s.skill_id for s in bundle.skills}
        extra = [e for e in self.registry.context_entries(actor.tenant_id, role) if e.skill_id not in have]
        update: dict[str, Any] = {"skills": [*bundle.skills, *extra]}
        prompt = self._prompt(actor.tenant_id, role)
        if prompt is not None:
            update["role"] = [*bundle.role, prompt]
        return bundle.model_copy(update=update)

    def _prompt(self, tenant_id: str, role: AgentRole) -> Any:
        if self.overlays is None:
            return None
        try:
            ov = self.overlays.prompt_appendix(tenant_id, role.value)
        except Exception as e:  # noqa: BLE001 - overlay unavailable → baseline role prompt
            log.warning("prompt overlay unavailable for %s/%s: %s", tenant_id, role.value, e)
            return None
        if ov is None:
            return None
        from msn_ai.context.types import SourceDoc
        from msn_ai.core.vocabulary import Trust

        n, text = ov
        return SourceDoc(ref=f"loopc://prompt/{role.value}", text=text, version=f"lc{n}", trust=Trust.APPROVED)
