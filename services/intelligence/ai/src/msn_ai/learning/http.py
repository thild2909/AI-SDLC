"""Learning HTTP surface (AI HTTP admin API), mounted by the integrator: `mount_learning(app, deps, auth)`.

  GET  /v1/learning?kind=&role=&status=&scope=&projectId=&limit=   learning records (structured + legacy patterns)
  GET  /v1/learning/effectiveness?minInjections=                   per-learning injected runs, success rate, uplift
  GET  /v1/learning/{memoryId}                                     one learning (record + memory summary + evidence)
  POST /v1/learning {record, projectId?, evidenceIds, status?}     human-authored record → candidate | observed
  POST /v1/learning:propose {attributionId | failure, memoryIds?, applicableRoles?, projectId?, role?}
                                                                   LLM lesson proposer → shadow candidate (llm_proposed)
  POST /v1/learning:flag-ineffective {minInjections?, maxUplift?}  dispute (→ shadow) learnings with negative uplift
  POST /v1/learning/{memoryId}:promote-scope {toScope, reason, evidenceIds?, redactedText?, redactedContent?}
                                                                   project → organization (human only, leakage check)
  POST /v1/learning/{memoryId}:to-loop-c {includeSkill?, includeProfile?, includeDspy?}
                                                                   approved learning → Loop C candidates + eval case
                                                                   (+ DSPy dspy_program candidates when
                                                                   MSN_LOOP_C_DSPY_OPTIMIZE is on)

deps: `memory_manager` (required), `loop_c` (LoopC, optional → 503 for :to-loop-c), `attribution_store`
(AttributionStore, optional → attributionId lookups 503), `lesson_proposer` (LessonProposer) or `llm` (LLMClient;
neither → deterministic rule-based proposals), `memory_profiles` (ProfileRegistry, optional).
Tenant always comes from the credential. Reads: member/lead/admin/approver/auditor; writes/proposals: member/lead/admin;
scope promotion: lead/admin/approver (human principals only — enforced again by the manager); Loop C: lead/admin.
"""
from __future__ import annotations

import re
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError
from pydantic.alias_generators import to_camel

from msn_ai.core.llm import LLMRequest, LLMResponse
from msn_ai.core.vocabulary import AgentRole
from msn_ai.memory.errors import MemoryError
from msn_ai.memory.retrieval import CLASSIFICATION_RANK
from msn_ai.memory.store.types import ProjectVisible, UnitFilter
from msn_ai.memory.types import (
    Classification,
    EvidenceRefInput,
    LifecycleStatus,
    MemoryActor,
    MemoryDomain,
    MemoryUnit,
)

from .effectiveness import effectiveness, flag_ineffective
from .promote import LeakageError
from .proposer import FailureContext, LessonProposer
from .record import LearningRecord, from_memory

READ_ROLES = ("member", "lead", "admin", "approver", "auditor")
WRITE_ROLES = ("member", "lead", "admin")
PROMOTE_ROLES = ("lead", "admin", "approver")
LOOP_C_ROLES = ("lead", "admin")
_ROLE_MAP = {"approver": "reviewer", "auditor": "reviewer", "viewer": "reviewer", "member": "developer",
             "lead": "orchestrator", "admin": "orchestrator", "platform-admin": "orchestrator"}
_STATUS = {"NOT_FOUND": 404, "PERMISSION_DENIED": 403, "POLICY_DENY": 403, "APPROVAL_REQUIRED": 403, "CONFLICT": 409}


class _Body(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class CreateLearningBody(_Body):
    record: dict[str, Any]
    project_id: str | None = None
    evidence_ids: list[str] = Field(min_length=1)
    status: Literal["candidate", "observed"] = "candidate"
    idempotency_key: str | None = None


class PromoteScopeBody(_Body):
    to_scope: Literal["tenant", "global_msn"] = "tenant"
    reason: str = Field(min_length=1)
    evidence_ids: list[str] = Field(default_factory=list)
    redacted_text: str | None = None
    redacted_content: Any = None


class ProposeBody(_Body):
    attribution_id: str | None = None
    failure: dict[str, Any] | None = None
    memory_ids: list[str] = Field(default_factory=list)
    applicable_roles: list[str] = Field(default_factory=list)
    project_id: str | None = None
    role: str | None = None


class ToLoopCBody(_Body):
    include_skill: bool = True
    include_profile: bool = True
    #: also run the DSPy optimisation hook (train split only) → dspy_program candidates; only when
    #: MSN_LOOP_C_DSPY_OPTIMIZE is on (msn_ai.learning.dspy_bridge)
    include_dspy: bool = True


class FlagBody(_Body):
    min_injections: int = Field(default=5, ge=1)
    max_uplift: float = 0.0


class _NoLLM:
    """No model configured: the proposer always takes its deterministic fallback."""

    def complete(self, req: LLMRequest) -> LLMResponse:
        raise RuntimeError("no LLM configured for the lesson proposer")


def _camel(v: Any) -> Any:
    if isinstance(v, dict):
        return {re.sub(r"_([a-z])", lambda m: m.group(1).upper(), str(k)): _camel(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_camel(x) for x in v]
    return v


def _snake_keys(d: dict[str, Any]) -> dict[str, Any]:
    def sn(k: str) -> str:
        return re.sub(r"(?<!^)([A-Z])", r"_\1", k).lower()

    return {sn(k): (_snake_keys(v) if isinstance(v, dict) else v) for k, v in d.items()}


def learning_view(u: MemoryUnit, *, detail: bool = False) -> dict[str, Any]:
    rec = from_memory(u)
    out: dict[str, Any] = {
        "memoryId": u.memory_id, "version": u.version, "subject": u.subject, "scope": u.scope.value,
        "projectId": u.project_id, "lifecycleStatus": u.lifecycle_status.value, "injectionMode": u.injection_mode.value,
        "trustLevel": u.trust_level.value, "kind": u.kind.value if u.kind else None, "flags": list(u.flags),
        "learningKind": rec.learning_kind.value if rec else None, "learningId": rec.id if rec else None,
        "title": rec.title if rec else u.subject, "applicableRoles": [r.value for r in rec.applicable_roles] if rec else [],
        "createdBy": u.provenance.created_by, "createdAt": u.created_at, "updatedAt": u.updated_at,
    }
    if detail:
        out["text"] = u.text
        out["record"] = _camel(rec.model_dump(mode="json", exclude_none=True)) if rec else None
        out["evidence"] = [{"evidenceId": e.evidence_id, "sourceKind": e.source_kind, "withdrawnAt": e.withdrawn_at}
                           for e in u.evidence]
    return out


def mount_learning(app: Any, deps: Any, auth: Any) -> None:
    from fastapi import Depends, HTTPException, Query
    from fastapi.responses import JSONResponse

    from msn_ai.evaluation.loop_c import LoopCRefused

    from .dspy_bridge import dspy_enabled, run_dspy_optimization
    from .loop_bridge import propose_improvements

    def manager() -> Any:
        m = getattr(deps, "memory_manager", None)
        if m is None:
            raise HTTPException(503, "memory manager not configured")
        return m

    if MemoryError not in getattr(app, "exception_handlers", {}):
        @app.exception_handler(MemoryError)
        async def _mem_err(_: Any, e: MemoryError) -> Any:
            status = _STATUS.get(e.code, 400)
            return JSONResponse({"type": "about:blank", "title": e.code, "status": status, "detail": str(e)}, status)

    def need(p: Any, *roles: str) -> None:
        if not p.roles.intersection(roles):
            raise HTTPException(403, f"requires one of {', '.join(roles)}")

    def actor(p: Any, project_id: str | None = None) -> MemoryActor:
        role = next((_ROLE_MAP[r] for r in ("admin", "lead", "approver", "member", "auditor", "viewer")
                     if r in p.roles), "reviewer")
        return MemoryActor(tenant_id=p.tenant_id, project_id=project_id or None, principal=p.principal,
                           role=AgentRole(role))

    def clearance(p: Any) -> list[Classification]:
        top = CLASSIFICATION_RANK[manager().role_clearance.get(actor(p).role, Classification.INTERNAL)]
        return [c for c, rank in CLASSIFICATION_RANK.items() if rank <= top]

    def visible(p: Any, memory_id: str) -> MemoryUnit:
        u: MemoryUnit = manager().get(actor(p), memory_id)
        if u.domain != MemoryDomain.LEARNING or u.classification not in clearance(p):
            raise MemoryError("NOT_FOUND", f"Learning {memory_id} not found")
        return u

    def proposer() -> LessonProposer:
        lp = getattr(deps, "lesson_proposer", None)
        return lp if lp is not None else LessonProposer(getattr(deps, "llm", None) or _NoLLM())

    @app.get("/v1/learning")
    def list_learning(kind: str = "", role: str = "", status: str = "", scope: str = "", projectId: str = "",
                      limit: int = Query(100, ge=1, le=500), p: Any = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        need(p, *READ_ROLES)
        try:
            f = UnitFilter(domains=[MemoryDomain.LEARNING], statuses=[LifecycleStatus(status)] if status else None,
                           project=ProjectVisible(projectId) if projectId else None, classifications=clearance(p),
                           limit=500)
        except ValueError as exc:
            raise HTTPException(400, f"invalid filter: {exc}") from exc
        m = manager()
        items: list[dict[str, Any]] = []
        for row in m.store.query(p.tenant_id, f):
            if scope and row.scope.value != scope:
                continue
            c = row.content if isinstance(row.content, dict) else {}
            if kind and c.get("learning_kind") != kind:
                continue
            if role and role not in (c.get("applicable_roles") or []):
                continue
            items.append(learning_view(m.view(row)))
            if len(items) >= limit:
                break
        return {"items": items, "nextCursor": None}

    @app.get("/v1/learning/effectiveness")
    def learning_effectiveness(minInjections: int = Query(1, ge=1), p: Any = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        need(p, *READ_ROLES)
        rows = [e for e in effectiveness(manager().store, p.tenant_id) if e.injected_runs >= minInjections]
        return {"items": [_camel(e.model_dump(mode="json")) for e in rows]}

    @app.get("/v1/learning/{memory_id}")
    def get_learning(memory_id: str, p: Any = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        need(p, *READ_ROLES)
        return learning_view(visible(p, memory_id), detail=True)

    @app.post("/v1/learning", status_code=201)
    def create_learning(body: CreateLearningBody, p: Any = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        need(p, *WRITE_ROLES)
        try:
            rec = LearningRecord.model_validate(_snake_keys(body.record))
        except ValidationError as e:
            raise HTTPException(400, "; ".join(f"{'.'.join(map(str, x['loc']))}: {x['msg']}"
                                               for x in e.errors())) from None
        if rec.llm_proposed:
            raise HTTPException(400, "human-authored records cannot be marked llm_proposed")
        a = actor(p, body.project_id)
        m = manager()
        u = m.write(rec.to_write_input(a, idempotency_key=body.idempotency_key,
                                       evidence_refs=[EvidenceRefInput(evidence_id=e, source_kind="human_review")
                                                      for e in body.evidence_ids]))
        if body.status == "observed" and u.lifecycle_status == LifecycleStatus.CANDIDATE:
            u = m.transition(a, u.memory_id, LifecycleStatus.OBSERVED, reason="human-authored learning")
        return learning_view(u, detail=True)

    @app.post("/v1/learning:propose", status_code=201)
    def propose(body: ProposeBody, p: Any = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        need(p, *WRITE_ROLES)
        a = actor(p, body.project_id)
        m = manager()
        role = None
        if body.role:
            try:
                role = AgentRole(body.role)
            except ValueError:
                raise HTTPException(400, f"unknown role {body.role}") from None
        if body.attribution_id:
            store = getattr(deps, "attribution_store", None)
            if store is None:
                raise HTTPException(503, "attribution store not configured")
            rec = store.get(p.tenant_id, body.attribution_id)
            if rec is None:
                raise HTTPException(404, f"attribution {body.attribution_id} not found")
            ctx = FailureContext.from_attribution(rec, role=role)
        elif body.failure:
            try:
                ctx = FailureContext.model_validate({**_snake_keys(body.failure), **({"role": role} if role else {})})
            except ValidationError as e:
                raise HTTPException(400, str(e)) from None
        else:
            raise HTTPException(400, "attributionId or failure is required")
        memories: list[MemoryUnit] = []
        for mid in dict.fromkeys([*body.memory_ids, *ctx.related_memory_ids]):
            try:
                memories.append(m.get(a, mid))
            except MemoryError as exc:
                if exc.reason != "NOT_FOUND":
                    raise
        roles = []
        for r in body.applicable_roles:
            try:
                roles.append(AgentRole(r))
            except ValueError:
                raise HTTPException(400, f"unknown role {r}") from None
        res = proposer().propose(m, a, ctx, memories, applicable_roles=roles)
        return {**learning_view(res.memory, detail=True), "usedLlm": res.used_llm, "fallbackReason": res.fallback_reason}

    @app.post("/v1/learning:flag-ineffective")
    def flag(body: FlagBody | None = None, p: Any = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        need(p, "lead", "admin")
        b = body or FlagBody()
        ids = flag_ineffective(manager(), actor(p), min_injections=b.min_injections, max_uplift=b.max_uplift)
        return {"disputed": ids}

    @app.post("/v1/learning/{memory_id}:promote-scope", status_code=201)
    def promote(memory_id: str, body: PromoteScopeBody, p: Any = Depends(auth)) -> Any:  # noqa: B008
        need(p, *PROMOTE_ROLES)
        visible(p, memory_id)
        try:
            u = manager().promote_scope(actor(p), memory_id, body.to_scope, body.reason,
                                        [EvidenceRefInput(evidence_id=e, source_kind="human_review")
                                         for e in body.evidence_ids],
                                        redacted_text=body.redacted_text, redacted_content=body.redacted_content)
        except LeakageError as e:
            return JSONResponse({"type": "about:blank", "title": "PROJECT_LEAKAGE", "status": 422, "detail": str(e),
                                 "hint": e.hint, "findings": [{"type": f.type, "value": f.value, "where": f.where}
                                                              for f in e.findings]}, 422)
        return learning_view(u, detail=True)

    @app.post("/v1/learning/{memory_id}:to-loop-c", status_code=201)
    def to_loop_c(memory_id: str, body: ToLoopCBody | None = None, p: Any = Depends(auth)) -> Any:  # noqa: B008
        need(p, *LOOP_C_ROLES)
        loop_c = getattr(deps, "loop_c", None)
        if loop_c is None:
            raise HTTPException(503, "Loop C is not configured")
        b = body or ToLoopCBody()
        u = visible(p, memory_id)
        try:
            res = propose_improvements(u, loop_c, proposed_by=p.principal, include_skill=b.include_skill,
                                       include_profile=b.include_profile,
                                       profiles=getattr(deps, "memory_profiles", None) or manager().profiles)
        except LoopCRefused as e:
            return JSONResponse({"type": "about:blank", "title": "LOOP_C_REFUSED", "status": 409, "detail": str(e)}, 409)
        if b.include_dspy and dspy_enabled(deps):
            cands, skipped = run_dspy_optimization(deps, loop_c, p.tenant_id, p.principal)
            res = res.model_copy(update={"candidates": [*res.candidates, *cands], "skipped": [*res.skipped, *skipped]})
        return _camel(res.model_dump(mode="json"))


__all__ = ["learning_view", "mount_learning"]
