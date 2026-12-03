"""FastAPI HTTP surface of the AI service (MSN_HTTP_PORT, default 8090).

* `/healthz` (liveness), `/readyz` (Postgres + memory store reachable)
* Memory / skills admin endpoints of docs/08 §9 used by the console (apps/console/lib/server/ai.ts):
  `GET /v1/memory?q=&domain=&status=&projectId=&limit=`, `GET /v1/memory/{id}:explain`,
  `POST /v1/memory/{id}:transition {to, reason}`, `POST /v1/memory:forget {ids, reason, hard}`,
  `GET /v1/memory/metrics`.
* Skill management + agent role skill bindings (msn_ai.agents.skills): `/v1/skills*`, `/v1/agents/roles*` — see
  `_mount_skills`.

Auth mirrors the platform: `Authorization: Bearer <token>` resolved through `MSN_AUTH_DEV_TOKENS`
(`token=tenant:principal:role1|role2,…`, local/dev/test only), `MSN_SERVICE_TOKEN` + `x-msn-tenant`, or — for console
sessions, API tokens and JWTs — the platform itself (`MSN_PLATFORM_URL` → `GET /v1/auth/me`, cached
`MSN_AI_AUTH_CACHE_SEC`, default 15 s; unreachable platform → 503). Roles follow the platform's implication (admin ⊃
lead ⊃ member, admin ⊃ approver, platform-admin ⊃ all). The tenant always comes from the credential, never the query. Reads: member/lead/admin/approver/auditor, filtered by the
classification clearance of the mapped role; transition: lead/admin/approver; forget: admin.
Memory content is untrusted data and is returned as text only.
"""
from __future__ import annotations

import logging
import os
import re
import threading
from dataclasses import dataclass
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from pydantic.alias_generators import to_camel

log = logging.getLogger("msn_ai.http")

_ROLE_MAP = {"approver": "reviewer", "auditor": "reviewer", "viewer": "reviewer", "member": "developer",
             "lead": "orchestrator", "admin": "orchestrator", "platform-admin": "orchestrator"}
#: Memory reads (list / explain / metrics). `viewer` is excluded: memory holds tenant-internal knowledge.
_READ_ROLES = ("member", "lead", "admin", "approver", "auditor")


#: Role implication of the platform RBAC (services/control-plane/platform src/auth/authenticator.ts `hasRole`):
#: admin ⊃ lead ⊃ member, admin ⊃ approver, platform-admin ⊃ every role.
_IMPLIES: dict[str, frozenset[str]] = {
    "admin": frozenset({"lead", "member", "approver"}),
    "lead": frozenset({"member"}),
    "platform-admin": frozenset({"admin", "lead", "member", "approver", "auditor", "viewer"}),
}


def expand_roles(roles: frozenset[str] | set[str] | list[str]) -> frozenset[str]:
    out = set(roles)
    for r in list(out):
        out |= _IMPLIES.get(r, frozenset())
    return frozenset(out)


@dataclass(frozen=True)
class Principal:
    tenant_id: str
    principal: str
    roles: frozenset[str]

    def __post_init__(self) -> None:
        object.__setattr__(self, "roles", expand_roles(self.roles))


class PlatformAuth:
    """Resolves platform-issued credentials (console sessions `msnses.…`, API tokens `msnpat.…`, JWTs) by asking the
    platform who the bearer is (`GET {MSN_PLATFORM_URL}/v1/auth/me`): tenant, user id and roles come from the platform's
    directory, so deactivation / revocation / role changes apply here too (after at most `ttl_s`). The token itself is
    never stored — the cache key is its SHA-256. Fails closed: an unreachable platform is 503, never a guess."""

    def __init__(self, base_url: str, ttl_s: float = 15.0, negative_ttl_s: float = 5.0, timeout_s: float = 5.0,
                 max_entries: int = 10_000, get: Any = None) -> None:
        self.base = base_url.rstrip("/")
        self.ttl, self.neg_ttl, self.timeout, self.max = ttl_s, negative_ttl_s, timeout_s, max_entries
        self._get = get
        self._cache: dict[str, tuple[float, Principal | None]] = {}
        self._lock = threading.Lock()

    def _fetch(self, token: str) -> tuple[int, dict[str, Any]]:
        if self._get is not None:
            status, body = self._get(f"{self.base}/v1/auth/me", token)
            return int(status), dict(body or {})
        import httpx

        r = httpx.get(f"{self.base}/v1/auth/me", headers={"authorization": f"Bearer {token}", "accept": "application/json"},
                      timeout=self.timeout)
        try:
            body = r.json()
        except ValueError:
            body = {}
        return r.status_code, body if isinstance(body, dict) else {}

    def resolve(self, token: str) -> Principal | None:
        import hashlib
        import time

        key = hashlib.sha256(token.encode()).hexdigest()
        now = time.monotonic()
        with self._lock:
            hit = self._cache.get(key)
            if hit and hit[0] > now:
                return hit[1]
        try:
            status, me = self._fetch(token)
        except Exception as exc:  # noqa: BLE001 - network failure: fail closed with 503 (not cached)
            log.warning("platform auth unavailable: %s", type(exc).__name__)
            raise PlatformAuthUnavailable from None
        if status >= 500:
            raise PlatformAuthUnavailable
        p: Principal | None = None
        if status == 200 and me.get("tenantId") and (me.get("userId") or me.get("subject")):
            who = str(me.get("userId") or me.get("subject"))
            p = Principal(str(me["tenantId"]), who if who.startswith(("user:", "service:")) else f"user:{who}",
                          frozenset(str(r) for r in me.get("roles") or []))
        with self._lock:
            if len(self._cache) >= self.max:
                self._cache = {k: v for k, v in self._cache.items() if v[0] > now}
                if len(self._cache) >= self.max:
                    self._cache.clear()
            self._cache[key] = (now + (self.ttl if p else self.neg_ttl), p)
        return p


class PlatformAuthUnavailable(RuntimeError):
    pass


def parse_dev_tokens(raw: str) -> dict[str, Principal]:
    out: dict[str, Principal] = {}
    for part in (raw or "").split(","):
        part = part.strip()
        if not part or "=" not in part:
            continue
        tok, rest = part.split("=", 1)
        bits = rest.split(":")
        if len(bits) < 2:
            continue
        roles = frozenset(r for r in (bits[2].split("|") if len(bits) > 2 else []) if r)
        out[tok.strip()] = Principal(bits[0], bits[1] if bits[1].startswith(("user:", "human:")) else f"user:{bits[1]}",
                                     roles)
    return out


class TransitionBody(BaseModel):
    to: str
    reason: str = ""


class ForgetBody(BaseModel):
    ids: list[str]
    reason: str = "rejection"
    hard: bool = False


_SOURCE_KINDS = frozenset({"file", "config", "adr", "spec", "iac", "code_index", "url"})


class SourceChangedBody(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")
    kind: str
    ref: str = Field(min_length=1, max_length=500)
    project_id: str | None = None
    reason: str = ""


def create_app(deps: Any) -> Any:
    from fastapi import Depends, FastAPI, Header, HTTPException, Query
    from fastapi.responses import JSONResponse

    from msn_ai.core.vocabulary import AgentRole
    from msn_ai.memory.errors import MemoryError as MemErr
    from msn_ai.memory.evaluation import MemoryEvaluator
    from msn_ai.memory.retrieval import CLASSIFICATION_RANK
    from msn_ai.memory.store.types import ProjectVisible, UnitFilter
    from msn_ai.memory.types import Classification, LifecycleStatus, MemoryActor, MemoryDomain, SelectIds

    env = os.environ.get("MSN_ENV", "local")
    dev_tokens = parse_dev_tokens(os.environ.get("MSN_AUTH_DEV_TOKENS", "")) if env in ("local", "dev", "test") else {}
    service_token = os.environ.get("MSN_SERVICE_TOKEN", "")
    platform_auth: PlatformAuth | None = getattr(deps, "platform_auth", None)
    if platform_auth is None and os.environ.get("MSN_PLATFORM_URL"):
        platform_auth = PlatformAuth(os.environ["MSN_PLATFORM_URL"],
                                     ttl_s=float(os.environ.get("MSN_AI_AUTH_CACHE_SEC", "15")))
    app = FastAPI(title="msn-ai", version="0.1.0")
    from msn_ai.core.telemetry import METRICS, instrument_fastapi

    instrument_fastapi(app)  # server spans only when OTEL_EXPORTER_OTLP_ENDPOINT is set (query strings redacted)

    @app.get("/metrics")
    def metrics() -> Any:
        """Prometheus metrics (LLM calls, judgments, retrieval latency, groundedness) — counts only, no content."""
        from fastapi.responses import Response
        from prometheus_client import CONTENT_TYPE_LATEST

        return Response(METRICS.render(), media_type=CONTENT_TYPE_LATEST)

    def auth(authorization: str = Header(default=""), x_msn_tenant: str = Header(default="")) -> Principal:
        import hmac

        tok = authorization.removeprefix("Bearer ").strip() if authorization.startswith("Bearer ") else ""
        if not tok or len(tok) > 4096:
            raise HTTPException(401, "authentication required")
        if tok in dev_tokens:
            return dev_tokens[tok]
        if service_token and hmac.compare_digest(tok, service_token):
            if not x_msn_tenant:
                raise HTTPException(401, "service token requires x-msn-tenant")
            return Principal(x_msn_tenant, "service:platform", frozenset({"admin"}))
        if platform_auth is not None:
            try:
                p = platform_auth.resolve(tok)
            except PlatformAuthUnavailable:
                raise HTTPException(503, "authentication backend (platform) unavailable") from None
            if p is not None:
                return p
        raise HTTPException(401, "authentication required")

    def actor(p: Principal, project_id: str | None = None) -> MemoryActor:
        role = next((_ROLE_MAP[r] for r in ("admin", "lead", "approver", "member", "auditor", "viewer")
                     if r in p.roles), "reviewer")
        return MemoryActor(tenant_id=p.tenant_id, project_id=project_id or None, principal=p.principal,
                           role=AgentRole(role))

    def need(p: Principal, *roles: str) -> None:
        if not p.roles.intersection(roles):
            raise HTTPException(403, f"requires one of {', '.join(roles)}")

    def summary(u: Any) -> dict[str, Any]:
        return {"memoryId": u.memory_id, "version": u.version, "subject": u.subject, "domain": str(u.domain.value),
                "form": str(u.form.value), "lifecycleStatus": str(u.lifecycle_status.value),
                "trustLevel": str(u.trust_level.value), "scope": str(u.scope.value), "projectId": u.project_id,
                "validFrom": u.valid_from, "validUntil": u.valid_until, "usage": None}

    @app.exception_handler(MemErr)
    async def _mem_err(_: Any, e: MemErr) -> Any:
        status = {"NOT_FOUND": 404, "FORBIDDEN": 403, "ILLEGAL_TRANSITION": 409, "CONFLICT": 409}.get(e.code, 400)
        return JSONResponse({"type": "about:blank", "title": e.code, "status": status, "detail": str(e)}, status)

    @app.get("/healthz")
    def healthz() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/readyz")
    def readyz() -> Any:
        try:
            deps.memory_manager.store.query("__readyz__", UnitFilter(limit=1))
            return {"status": "ready"}
        except Exception as exc:  # noqa: BLE001
            return JSONResponse({"status": "not_ready", "reason": str(exc)[:200]}, 503)

    def clearance(p: Principal) -> list[Classification]:
        """Classifications the principal's mapped role may read (same table as the agent clearance in must_get)."""
        top = CLASSIFICATION_RANK[deps.memory_manager.role_clearance.get(actor(p).role, Classification.INTERNAL)]
        return [c for c, rank in CLASSIFICATION_RANK.items() if rank <= top]

    @app.get("/v1/memory")
    def search(q: str = "", domain: str = "", status: str = "", projectId: str = "",
               limit: int = Query(50, ge=1, le=500), p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008 - FastAPI dependency injection
        need(p, *_READ_ROLES)
        try:
            f = UnitFilter(domains=[MemoryDomain(domain)] if domain else None,
                           statuses=[LifecycleStatus(status)] if status else None,
                           project=ProjectVisible(projectId) if projectId else None,
                           classifications=clearance(p), text_contains=q or None, limit=limit)
        except ValueError as exc:
            raise HTTPException(400, f"invalid filter: {exc}") from exc
        rows = deps.memory_manager.store.query(p.tenant_id, f)
        return {"items": [summary(deps.memory_manager.view(r)) for r in rows], "nextCursor": None}

    @app.get("/v1/memory/metrics")
    def metrics(p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008 - FastAPI dependency injection
        need(p, *_READ_ROLES)
        r = MemoryEvaluator(deps.memory_manager.store).report(p.tenant_id)
        # `accuracy` needs labelled ground truth, which the evaluator does not have -> stays null.
        return {"precisionAtK": r.precision_at_k.precision, "accuracy": None, "staleness": r.staleness_rate,
                "utility": r.utility.uplift, "isolationViolations": r.isolation_violations}

    @app.get("/v1/memory/{memory_id}:explain")
    def explain(memory_id: str, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008 - FastAPI dependency injection
        need(p, *_READ_ROLES)
        a = actor(p)
        unit = deps.memory_manager.get(a, memory_id)
        if unit.classification not in clearance(p):  # invisible -> NOT_FOUND (no existence leak), as in must_get
            raise MemErr("NOT_FOUND", f"Memory {memory_id} not found")
        trail = deps.memory_manager.explain(a, memory_id)
        t = trail.model_dump(mode="json")
        return {"memory": {**summary(unit), "text": unit.text}, "provenance": t.get("evidence", []),
                "transitions": t.get("versions", t.get("history", [])), "trail": t}

    @app.post("/v1/memory/{memory_id}:transition")
    def transition(memory_id: str, body: TransitionBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008 - FastAPI dependency injection
        need(p, "lead", "admin", "approver")
        u = deps.memory_manager.transition(actor(p), memory_id, body.to, reason=body.reason)
        return summary(u)

    @app.post("/v1/memory:forget")
    def forget(body: ForgetBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008 - FastAPI dependency injection
        need(p, "admin")
        if not body.ids:
            raise HTTPException(400, "ids required")
        r = deps.memory_manager.forget(actor(p), SelectIds(body.ids), body.reason,  # type: ignore[arg-type]
                                       body.hard or body.reason == "erasure")
        return {"forgotten": r.affected, "memoryIds": r.memory_ids, "hard": r.hard, "auditId": r.audit_id}

    @app.post("/v1/memory:source-changed")
    def source_changed(body: SourceChangedBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        """An authoritative source changed (platform: spec approved / superseded; ADR registry; config change):
        revalidate the memories citing it. Also exposed as gRPC MemoryService.SourceChanged."""
        need(p, "lead", "admin", "approver")
        if body.kind not in _SOURCE_KINDS:
            raise HTTPException(400, f"kind must be one of {'|'.join(sorted(_SOURCE_KINDS))}")
        sys_actor = MemoryActor(tenant_id=p.tenant_id, project_id=body.project_id or None,
                                principal=p.principal, role=AgentRole.ORCHESTRATOR)
        rep = deps.memory_manager.on_authoritative_source_changed(sys_actor, body.kind, body.ref)
        return {"checked": rep.checked, "consistent": rep.consistent, "invalidated": rep.invalidated,
                "unavailable": rep.unavailable}

    _mount_skills(app, deps, auth)
    _mount_marketplaces(app, deps, auth)
    _mount_product_research(app, deps, auth)
    from msn_ai.evaluation.admin import mount_loop_c  # Loop C status / approve / adopt / rollback (owner/admin)
    mount_loop_c(app, deps, auth)
    from msn_ai.evaluation.reports_http import mount_evaluation_reports  # GET /v1/evaluation/* (benchmark reports)
    mount_evaluation_reports(app, deps, auth)
    from msn_ai.learning.loop_c_http import mount_loop_c_lifecycle  # propose / shadow / evaluate / active / dspy
    mount_loop_c_lifecycle(app, deps, auth)
    from msn_ai.knowledge.kb.http import mount_knowledge  # /v1/knowledge* (5 KB × 12 SDLC domains)
    from msn_ai.learning.http import mount_learning  # /v1/learning* (Learning Knowledge loop)
    mount_knowledge(app, deps, auth)
    mount_learning(app, deps, auth)
    from msn_ai.verification.http import mount_groundedness  # POST /v1/verify/groundedness
    mount_groundedness(app, deps, auth)
    from msn_ai.ops.http import mount_triage  # POST /v1/ops/triage (SE0 deployment triage, read-only)
    mount_triage(app, deps, auth)
    return app


# ============================================================================================== skills admin
def _camel(v: Any) -> Any:
    if isinstance(v, dict):
        return {re.sub(r"_([a-z])", lambda m: m.group(1).upper(), k): _camel(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_camel(x) for x in v]
    return v


class _CamelBody(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class NewSkillBody(_CamelBody):
    skill_id: str
    version: str | None = None
    title: str
    summary: str
    body: str = ""
    keywords: list[str] = Field(default_factory=list)
    paths: list[str] = Field(default_factory=list)
    change_note: str = ""


class SkillRefBody(_CamelBody):
    skill_id: str
    version: str


class QABody(_CamelBody):
    question_id: str = ""
    question: str = ""
    answer: str


class DiscoveryBody(_CamelBody):
    request: str = Field(min_length=3, max_length=20_000)
    answered: list[QABody] = Field(default_factory=list, max_length=50)
    tier: str = "T1"


class SkillProposalBody(_CamelBody):
    """A consolidation SkillProposal (memory.types.SkillProposal) to import as a learned draft skill."""

    proposal_id: str
    tenant_id: str
    skill_id: str
    version: str
    branch: str = ""
    path: str = ""
    title: str
    body: str
    pr_description: str = ""
    learning_memory_id: str
    source_episode_ids: list[str] = Field(default_factory=list)
    signature: str


class RoleSkillsBody(_CamelBody):
    skills: list[str]
    expected_version: int | None = None


def _mount_skills(app: Any, deps: Any, auth: Any) -> None:
    """Skill management (msn_ai.agents.skills; docs/08 §9 "Skills"):

      GET  /v1/skills                          catalogue: effective + built-in + tenant versions + roles using each skill,
                                               plus consolidation proposals (memory.skills_index, read-only)
      GET  /v1/skills/item?skillId=            one skill
      POST /v1/skills                          new draft version {skillId, version?, title, summary, body, keywords, paths, changeNote}  lead/admin
      POST /v1/skills:activate {skillId, version}    draft → active (previous active → deprecated)            admin/approver, four-eyes outside local/dev/test
      POST /v1/skills:deprecate {skillId, version}                                                             admin/approver
      GET  /v1/agents/roles                    every agent role with its default and effective skills
      PUT  /v1/agents/roles/{role}/skills {skills, expectedVersion?}   replace the role's skill set            lead/admin
      POST /v1/agents/roles/{role}/skills:reset                         back to the role default               lead/admin
      GET  /v1/agents/roles/{role}/skills/history                       binding versions (append-only)
      GET  /v1/agents/roles/{role}/prompt      compiled vendor-neutral system prompt with the tenant's skills (what the agent gets)
    """
    from fastapi import Depends, HTTPException
    from fastapi.responses import JSONResponse

    from msn_ai.agents.compilers import compile_generic_prompts
    from msn_ai.agents.roles import ROLES
    from msn_ai.agents.skills import Actor, NewSkillVersion, SkillError, SkillRegistry, loop_c_adoption_check
    from msn_ai.core.vocabulary import AgentRole

    registry: SkillRegistry | None = getattr(deps, "skill_registry", None)
    if registry is None:  # learned skills activate only after a Loop C adoption (fail closed without Loop C)
        lc = getattr(deps, "loop_c", None)
        registry = SkillRegistry(adoption_check=loop_c_adoption_check(lc) if lc is not None else None,
                                 overlays=getattr(deps, "adoptions", None))

    @app.exception_handler(SkillError)
    async def _skill_err(_: Any, e: SkillError) -> Any:
        status = {"NOT_FOUND": 404, "FORBIDDEN": 403, "CONFLICT": 409}.get(e.code, 400)
        return JSONResponse({"type": "about:blank", "title": e.code, "status": status, "detail": str(e)}, status)

    def actor(p: Principal) -> Actor:
        return Actor(p.tenant_id, p.principal, p.roles)

    def reader(p: Principal = Depends(auth)) -> Principal:  # noqa: B008 - FastAPI dependency injection
        """Skill reads: same roles as memory reads (tenant skills are tenant-internal know-how)."""
        if not p.roles.intersection(_READ_ROLES):
            raise HTTPException(403, f"requires one of {', '.join(_READ_ROLES)}")
        return p

    def role_of(role: str) -> AgentRole:
        try:
            r = AgentRole(role)
        except ValueError:
            raise HTTPException(404, f"no agent role {role}") from None
        if r not in ROLES:
            raise HTTPException(404, f"no agent role {role}")
        return r

    def role_meta(r: AgentRole) -> dict[str, Any]:
        d = ROLES[r]
        return {"version": d.version, "modelTierHint": d.model_tier_hint.value,
                "sideEffectCeiling": d.side_effect_ceiling.value, "sandboxProfile": d.sandbox_profile,
                "hooksProfile": d.hooks_profile, "outputSchema": d.output_schema, "canWrite": d.can_write(),
                "allowedCapabilities": d.effective_capabilities(), "deniedCapabilities": d.denied_expanded()}

    @app.get("/v1/skills")
    def skills(p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008 - FastAPI dependency injection
        items = [_camel(v.model_dump(mode="json")) for v in registry.catalog(p.tenant_id)]
        proposals: list[dict[str, Any]] = []
        store = getattr(getattr(deps, "memory_manager", None), "store", None)
        if store is not None and hasattr(store, "list_skills"):
            try:
                proposals = [_camel(r.model_dump(mode="json")) for r in store.list_skills(p.tenant_id)]
            except Exception as exc:  # noqa: BLE001 - proposals are informational; the catalogue must still load
                log.warning("skills_index unavailable: %s", exc)
        return {"items": items, "proposals": proposals, "nextCursor": None}

    @app.get("/v1/skills/item")
    def skill(skillId: str, p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        return _camel(registry.get(p.tenant_id, skillId).model_dump(mode="json"))

    @app.post("/v1/skills", status_code=201)
    def create_skill(body: NewSkillBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        try:
            req = NewSkillVersion.model_validate(body.model_dump())
        except ValidationError as e:
            raise HTTPException(400, "; ".join(f"{'.'.join(map(str, x['loc']))}: {x['msg']}" for x in e.errors())) from None
        return _camel(registry.create_version(actor(p), req).model_dump(mode="json"))

    @app.post("/v1/skills:activate")
    def activate(body: SkillRefBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        return _camel(registry.activate(actor(p), body.skill_id, body.version).model_dump(mode="json"))

    @app.post("/v1/skills:fromProposal", status_code=201)
    def from_proposal(body: SkillProposalBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        """Instinct → skill: a recorded consolidation proposal becomes a learned DRAFT (activation needs Loop C)."""
        store = getattr(getattr(deps, "memory_manager", None), "store", None)
        if store is None or not hasattr(store, "list_skills"):
            raise HTTPException(503, "memory skills index unavailable")
        recorded = next((r for r in store.list_skills(p.tenant_id)
                         if r.skill_id == body.skill_id and r.version == body.version), None)
        return _camel(registry.import_proposal(actor(p), body, recorded).model_dump(mode="json"))

    @app.post("/v1/skills:deprecate")
    def deprecate(body: SkillRefBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        return _camel(registry.deprecate(actor(p), body.skill_id, body.version).model_dump(mode="json"))

    @app.get("/v1/agents/roles")
    def roles(p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        return {"items": [{**_camel(v.model_dump(mode="json")), **role_meta(v.role)}
                          for v in registry.role_skills(p.tenant_id)]}

    @app.put("/v1/agents/roles/{role}/skills")
    def set_role_skills(role: str, body: RoleSkillsBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        v = registry.set_role_skills(actor(p), role_of(role), body.skills, body.expected_version)
        return {**_camel(v.model_dump(mode="json")), **role_meta(v.role)}

    @app.post("/v1/agents/roles/{role}/skills:reset")
    def reset_role_skills(role: str, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        v = registry.reset_role_skills(actor(p), role_of(role))
        return {**_camel(v.model_dump(mode="json")), **role_meta(v.role)}

    @app.get("/v1/agents/roles/{role}/skills/history")
    def role_history(role: str, p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        return {"items": [_camel(b.model_dump(mode="json"))
                          for b in registry.store.binding_history(p.tenant_id, role_of(role))]}

    @app.get("/v1/agents/roles/{role}/prompt")
    def role_prompt(role: str, p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        r = role_of(role)
        docs = registry.skill_docs(p.tenant_id, [r])
        ids = [v.skill_id for v in registry.skills_for_role(p.tenant_id, r)]
        prompt = compile_generic_prompts([ROLES[r]], docs, {r.value: ids})[f"system-prompts/{r.value}.md"]
        return {"role": r.value, "skills": ids, "prompt": prompt}


class MarketplaceAddBody(_CamelBody):
    url: str
    ref: str = ""


class MarketplaceRefBody(_CamelBody):
    marketplace_id: str


class MarketplaceImportBody(_CamelBody):
    marketplace_id: str
    item_id: str
    skill_id: str | None = None


class MarketplaceImportedBody(_CamelBody):
    marketplace_id: str
    item_id: str
    integration_id: str


class MarketplaceUninstallBody(_CamelBody):
    marketplace_id: str
    item_id: str


class MarketplaceForgetBody(_CamelBody):
    integration_id: str = Field(pattern=r"^int_[0-9a-z]{26}$")


class SkillUsageBody(_CamelBody):
    skills: list[str]
    source: str = "assistant"


def _mount_marketplaces(app: Any, deps: Any, auth: Any) -> None:
    """Plugin marketplaces + skill usage (msn_ai.agents.marketplace; console /plugins):

      GET  /v1/marketplaces                              registered sources, best score first (with criteria)
      POST /v1/marketplaces {url, ref?}                  add a GitHub repository, scan and score it            lead/admin
      POST /v1/marketplaces:sync {marketplaceId}         re-scan (new commit, new items, updates)               lead/admin
      POST /v1/marketplaces:remove {marketplaceId}       drop the source (imported objects stay)                admin
      GET  /v1/marketplaces/items?marketplaceId=&kind=   items (skills / connectors), importable then by score
      POST /v1/marketplaces:import {marketplaceId, itemId, skillId?}         skill → DRAFT tenant version   lead/admin
      POST /v1/marketplaces:imported {marketplaceId, itemId, integrationId}  record a connector the console
                                                                             created as a platform integration  admin
      POST /v1/marketplaces:uninstall {marketplaceId, itemId}  undo an import (skill: deprecate its versions,
                                                               lead/admin; connector: forget it, admin)
      POST /v1/marketplaces:forgetConnector {integrationId}    the integration was deleted: re-importable   admin
      GET  /v1/skills/usage?days=30                      skill use counts (agents + assistant), most used first
      POST /v1/skills/usage {skills, source:"assistant"} the Workspace assistant used these skills this turn   member+
    """
    import re as _re

    from fastapi import Depends, HTTPException

    from msn_ai.agents.marketplace import InMemorySkillUsageStore, MarketplaceService
    from msn_ai.agents.skills import Actor, SkillRegistry

    registry: SkillRegistry = getattr(deps, "skill_registry", None) or SkillRegistry()
    service: MarketplaceService = getattr(deps, "marketplaces", None) or MarketplaceService(__import__(
        "msn_ai.agents.marketplace", fromlist=["InMemoryMarketplaceStore"]).InMemoryMarketplaceStore(), registry)
    usage = getattr(deps, "skill_usage", None) or InMemorySkillUsageStore()

    def actor(p: Principal) -> Actor:
        return Actor(p.tenant_id, p.principal, p.roles)

    def reader(p: Principal = Depends(auth)) -> Principal:  # noqa: B008 - FastAPI dependency injection
        if not p.roles.intersection(_READ_ROLES):
            raise HTTPException(403, f"requires one of {', '.join(_READ_ROLES)}")
        return p

    def mp_view(m: Any) -> dict[str, Any]:
        return _camel(m.model_dump(mode="json"))

    def item_view(i: Any) -> dict[str, Any]:
        return {**_camel(i.model_dump(mode="json", exclude={"body"})), "updateAvailable": i.update_available,
                "bodyChars": len(i.body), "preview": i.body[:1200]}

    @app.get("/v1/marketplaces")
    def marketplaces(p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        return {"items": [mp_view(m) for m in service.marketplaces(p.tenant_id)]}

    @app.post("/v1/marketplaces", status_code=201)
    def add_marketplace(body: MarketplaceAddBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        return mp_view(service.add(actor(p), body.url, body.ref))

    @app.post("/v1/marketplaces:sync")
    def sync_marketplace(body: MarketplaceRefBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        return mp_view(service.sync(actor(p), body.marketplace_id))

    @app.post("/v1/marketplaces:remove")
    def remove_marketplace(body: MarketplaceRefBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        service.remove(actor(p), body.marketplace_id)
        return {"removed": body.marketplace_id}

    @app.get("/v1/marketplaces/items")
    def marketplace_items(marketplaceId: str | None = None, kind: str | None = None,
                          p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        if kind not in (None, "skill", "connector"):
            raise HTTPException(400, "kind must be skill or connector")
        return {"items": [item_view(i) for i in service.items(p.tenant_id, marketplaceId, kind)]}  # type: ignore[arg-type]

    @app.post("/v1/marketplaces:import", status_code=201)
    def import_item(body: MarketplaceImportBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        return _camel(service.import_skill(actor(p), body.marketplace_id, body.item_id, body.skill_id).model_dump(mode="json"))

    @app.post("/v1/marketplaces:imported")
    def imported_item(body: MarketplaceImportedBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        return item_view(service.mark_connector_imported(actor(p), body.marketplace_id, body.item_id, body.integration_id))

    @app.post("/v1/marketplaces:uninstall")
    def uninstall_item(body: MarketplaceUninstallBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        return item_view(service.uninstall(actor(p), body.marketplace_id, body.item_id))

    @app.post("/v1/marketplaces:forgetConnector")
    def forget_connector(body: MarketplaceForgetBody, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        return {"cleared": service.forget_connector(actor(p), body.integration_id)}

    @app.get("/v1/skills/usage")
    def skill_usage(days: int = 30, p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        if not 1 <= days <= 365:
            raise HTTPException(400, "days must be 1..365")
        return {"days": days, "items": [_camel(r.model_dump(mode="json")) for r in usage.summary(p.tenant_id, days)]}

    @app.post("/v1/skills/usage")
    def record_skill_usage(body: SkillUsageBody, p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        if body.source != "assistant":
            raise HTTPException(400, "only the assistant source is recorded over HTTP (agent use is recorded at context build)")
        ids = list(dict.fromkeys(s for s in body.skills if _re.fullmatch(r"[a-z][a-z0-9-]{1,62}(/[a-z0-9][a-z0-9-]{0,62})?", s)))[:10]
        known = {v.skill_id for v in registry.catalog(p.tenant_id)}
        ids = [s for s in ids if s in known]
        usage.record(p.tenant_id, [(s, "assistant", "") for s in ids])
        return {"recorded": ids}


def _mount_product_research(app: Any, deps: Any, auth: Any) -> None:
    """Product discovery and engineering-research assessment (read-only analysis, no side effects):

      POST /v1/product:discover {request, answered[], tier}  Double Diamond / JTBD / Mom Test brief + readiness
      POST /v1/research:assess {dossier}                     source credibility, freshness, dedup, corroboration,
                                                             claim verdicts, ADR readiness + ADR evidence markdown
      POST /v1/architecture/views:threatModel {model}        STRIDE per interaction (trust boundaries = node groups)
      POST /v1/architecture/views:drift {declared, actual}   declared diagram vs extracted model (measured findings)
      GET  /v1/architecture/views/states/{kind}              KG lifecycle state machine (Mermaid)
      GET  /v1/knowledge/existing-system?repo=               brownfield Existing System Specification
    """
    from fastapi import Depends, HTTPException

    from msn_ai.core.vocabulary import RiskTier
    from msn_ai.product.models import QA
    from msn_ai.research import ResearchDossier, adr_evidence_markdown, assess_dossier

    def reader(p: Principal = Depends(auth)) -> Principal:  # noqa: B008 - FastAPI dependency injection
        if not p.roles.intersection(_READ_ROLES):
            raise HTTPException(403, f"requires one of {', '.join(_READ_ROLES)}")
        return p

    engine: Any = None

    def product_engine() -> Any:
        nonlocal engine
        if engine is None:
            from msn_ai.product.service import build_engine

            engine = build_engine(deps)
        return engine

    @app.post("/v1/product:discover")
    def discover(body: DiscoveryBody, p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        try:
            tier = RiskTier(body.tier.strip().upper())
        except ValueError:
            raise HTTPException(400, f"tier must be T0..T4, got {body.tier!r}") from None
        answered = [QA(question_id=a.question_id, question=a.question, answer=a.answer) for a in body.answered]
        res = product_engine().discover(body.request, answered, tier)
        out = _camel(res.model_dump(mode="json"))
        out["unvalidatedAssumptions"] = [a.id for a in res.brief.unvalidated()]
        return dict(out)

    @app.post("/v1/architecture/views:threatModel")
    def threat_model_view(body: dict[str, Any], p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        """STRIDE per interaction from a c4/dataflow model (trust boundaries = node groups); computed by code."""
        from msn_ai.architecture.model import DiagramModel
        from msn_ai.architecture.views import threat_model

        try:
            model = DiagramModel.model_validate(body.get("model") or {})
        except ValidationError as e:
            raise HTTPException(400, f"invalid model: {e.errors()[0]['msg']}") from None
        return dict(_camel(threat_model(model).model_dump(mode="json")))

    @app.post("/v1/architecture/views:drift")
    def drift_view(body: dict[str, Any], p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        """Declared diagram vs extracted model: measured, actionable drift findings."""
        from msn_ai.architecture.model import DiagramModel
        from msn_ai.architecture.views import drift

        try:
            declared = DiagramModel.model_validate(body.get("declared") or {})
            actual = DiagramModel.model_validate(body.get("actual") or {})
        except ValidationError as e:
            raise HTTPException(400, f"invalid model: {e.errors()[0]['msg']}") from None
        return dict(_camel(drift(declared, actual, float(body.get("tolerance") or 0.0)).model_dump(mode="json")))

    @app.get("/v1/architecture/views/states/{kind}")
    def state_view_route(kind: str, p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        from msn_ai.architecture.views import state_view

        try:
            return {"kind": kind, "mermaid": state_view(kind)}
        except ValueError as e:
            raise HTTPException(404, str(e)) from None

    @app.get("/v1/knowledge/existing-system")
    def existing_system(repo: str, p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        """Brownfield Existing System Specification of an indexed repository (observed facts + unknowns)."""
        from msn_ai.knowledge.existing_system import existing_system_spec
        from msn_ai.knowledge.model import KgError

        ks = getattr(getattr(deps, "knowledge", None), "service", None)
        if ks is None:
            raise HTTPException(503, "knowledge service unavailable")
        try:
            return dict(_camel(existing_system_spec(ks.kg, p.tenant_id, repo).model_dump(mode="json")))
        except KgError as e:
            raise HTTPException(404 if e.code == "NOT_FOUND" else 400, str(e)) from None

    @app.post("/v1/research:assess")
    def research(body: dict[str, Any], p: Principal = Depends(reader)) -> dict[str, Any]:  # noqa: B008
        try:
            dossier = ResearchDossier.model_validate(body.get("dossier") or {})
        except ValidationError as e:
            raise HTTPException(400, "; ".join(f"{'.'.join(map(str, x['loc']))}: {x['msg']}" for x in e.errors())) from None
        a = assess_dossier(dossier)
        return {**_camel(a.model_dump(mode="json")), "adrEvidence": adr_evidence_markdown(dossier, a)}


def serve_in_thread(deps: Any, port: int, host: str = "0.0.0.0") -> tuple[Any, int]:
    """Run uvicorn in a daemon thread; returns (uvicorn.Server, bound port)."""
    import socket

    import uvicorn

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind((host, port))
    bound = sock.getsockname()[1]
    cfg = uvicorn.Config(create_app(deps), log_level="warning", lifespan="off")
    server = uvicorn.Server(cfg)
    server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
    threading.Thread(target=server.run, kwargs={"sockets": [sock]}, name="msn-ai-http", daemon=True).start()
    return server, bound
