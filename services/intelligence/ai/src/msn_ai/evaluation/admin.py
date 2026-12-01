"""Loop C admin surface (AI HTTP admin API) + domain events.

Endpoints (mounted by `http_api.create_app` through `mount_loop_c`; owner/admin role only, tenant from the credential):
  GET  /v1/loop-c/candidates?target=           candidates with state, shadow, evaluation, approval + active versions
  GET  /v1/loop-c/candidates/{id}              one candidate + its audit trail
  POST /v1/loop-c/candidates/{id}:approve {approved, note}   owner approval (LoopC: held-out pass, owner of the target,
                                                             not the proposer)
  POST /v1/loop-c/candidates/{id}:adopt        LoopC.adopt — still requires shadow → held-out pass → owner approval and a
                                               non-stale base version; emits `skill.adopted` for skill targets
                                               (`loop_c.adopted` otherwise)
  POST /v1/loop-c/rollback {target}            one-step rollback; emits `skill.rolled_back` / `loop_c.rolled_back`

The HTTP layer adds no shortcut: every invariant stays in `LoopC` (LoopCRefused → 409).
"""
from __future__ import annotations

import json
import os
from typing import Any

from pydantic import BaseModel

from msn_ai.core.events import DomainEvent, EventSink, emit_safely

from .loop_c import CandidateChange, LoopC, LoopCRefused

ADMIN_ROLES = ("owner", "admin")


class ApproveBody(BaseModel):
    approved: bool = True
    note: str = ""


class RollbackBody(BaseModel):
    target: str


class OwnerMap(dict[str, set[str]]):
    """LoopC.owners from MSN_LOOP_C_OWNERS (JSON {"target" | "prefix*" | "*": ["user:a", "*"]}). `"*"` as principal =
    any principal that passed the HTTP owner/admin role check. Lookup: exact target, then longest matching prefix*,
    then "*"."""

    def get(self, target: str, default: Any = None) -> Any:  # type: ignore[override]
        if target in self:
            return _Members(self[target])
        prefixes = sorted((k for k in self if k.endswith("*") and k != "*" and target.startswith(k[:-1])),
                          key=len, reverse=True)
        if prefixes:
            return _Members(self[prefixes[0]])
        if "*" in self:
            return _Members(self["*"])
        return default if default is not None else set()


class _Members(set[str]):
    def __contains__(self, item: object) -> bool:
        return set.__contains__(self, "*") or set.__contains__(self, item)


def owners_from_env(raw: str | None = None) -> OwnerMap:
    raw = os.environ.get("MSN_LOOP_C_OWNERS", "") if raw is None else raw
    if not raw.strip():
        return OwnerMap({"*": {"*"}})
    data = json.loads(raw)
    if not isinstance(data, dict):
        raise TypeError("MSN_LOOP_C_OWNERS must be a JSON object {target: [principals]}")
    return OwnerMap({str(k): {str(p) for p in (v if isinstance(v, list) else [v])} for k, v in data.items()})


class UnconfiguredHeldoutEvaluator:
    """Production placeholder until a sealed HeldoutProvider is wired: evaluation is REFUSED, so nothing can reach the
    approved/adopted states without a real held-out pass."""

    def evaluate(self, candidate: CandidateChange) -> Any:
        raise LoopCRefused("no sealed held-out evaluator is configured for this process")


def _event_type(target: str, what: str) -> str:
    return f"skill.{what}" if target.startswith("skill:") else f"loop_c.{what}"


class LoopCAdmin:
    def __init__(self, loop: LoopC, events: EventSink | None = None) -> None:
        self.loop = loop
        self.events = events

    def candidates(self, tenant_id: str, target: str | None = None) -> list[dict[str, Any]]:
        out = []
        for c in self.loop.store.list_candidates(tenant_id, target):
            d = c.model_dump(mode="json")
            d["active_version"] = self.loop.active_version(tenant_id, c.target)
            out.append(d)
        return out

    def candidate(self, tenant_id: str, cid: str) -> dict[str, Any]:
        c = self.loop.store.get(tenant_id, cid)
        if c is None:
            raise KeyError(cid)
        return {**c.model_dump(mode="json"), "active_version": self.loop.active_version(tenant_id, c.target),
                "audit": self.loop.store.audit_log(tenant_id, cid)}

    def approve(self, tenant_id: str, cid: str, principal: str, approved: bool, note: str = "") -> dict[str, Any]:
        return self.loop.approve(tenant_id, cid, principal, approved, note).model_dump(mode="json")

    def adopt(self, tenant_id: str, cid: str, principal: str) -> dict[str, Any]:
        a = self.loop.adopt(tenant_id, cid, principal)
        c = self.loop.store.get(tenant_id, cid)
        payload = {"target": a.target, "version": a.version, "candidate_id": a.candidate_id, "adopted_by": principal,
                   "kind": c.kind.value if c else "", "uplift": c.evaluation.uplift if c and c.evaluation else None}
        if c is not None and c.payload.get("skill_id"):
            payload.update(skill_id=c.payload.get("skill_id"), skill_version=c.payload.get("version"))
        emit_safely(self.events, DomainEvent(_event_type(a.target, "adopted"), tenant_id, principal, payload,
                                             idempotency_key=f"loopc:{a.target}:v{a.version}:adopted"))
        return a.model_dump(mode="json")

    def rollback(self, tenant_id: str, target: str, principal: str) -> dict[str, Any]:
        before = [a for a in self.loop.store.adoptions(tenant_id, target) if a.rolled_back_at is None]
        active = self.loop.rollback(tenant_id, target, principal)
        rolled = before[-1] if before else None
        payload = {"target": target, "rolled_back_version": rolled.version if rolled else None,
                   "candidate_id": rolled.candidate_id if rolled else None, "active_version": active,
                   "rolled_back_by": principal}
        emit_safely(self.events, DomainEvent(_event_type(target, "rolled_back"), tenant_id, principal, payload,
                                             idempotency_key=f"loopc:{target}:v{payload['rolled_back_version']}:rb"))
        return payload


def build_loop_c(settings: Any, *, store: Any = None, evaluator: Any = None, owners: Any = None) -> LoopC:
    """Production LoopC: PgLoopCStore (MSN_LOOP_C_STORE=memory for process-local), owners from MSN_LOOP_C_OWNERS."""
    if store is None:
        if os.environ.get("MSN_LOOP_C_STORE", "postgres").lower() == "memory":
            from .loop_c import InMemoryLoopCStore
            store = InMemoryLoopCStore()
        else:
            from .store import PgLoopCStore
            store = PgLoopCStore()
    return LoopC(store=store, evaluator=evaluator or UnconfiguredHeldoutEvaluator(),
                 owners=owners if owners is not None else owners_from_env())


def mount_loop_c(app: Any, deps: Any, auth: Any) -> None:
    from fastapi import Depends, HTTPException
    from fastapi.responses import JSONResponse

    admin: LoopCAdmin | None = getattr(deps, "loop_c_admin", None)

    def owner(p: Any = Depends(auth)) -> Any:  # noqa: B008 - FastAPI dependency injection
        if not p.roles.intersection(ADMIN_ROLES):
            raise HTTPException(403, f"requires one of {', '.join(ADMIN_ROLES)}")
        if admin is None:
            raise HTTPException(503, "Loop C is not configured in this process")
        return p

    @app.exception_handler(LoopCRefused)
    async def _refused(_: Any, e: LoopCRefused) -> Any:
        return JSONResponse({"type": "about:blank", "title": "LOOP_C_REFUSED", "status": 409, "detail": str(e)}, 409)

    def must(fn: Any) -> Any:
        try:
            return fn()
        except KeyError:
            raise HTTPException(404, "candidate not found") from None

    @app.get("/v1/loop-c/candidates")
    def list_candidates(target: str = "", p: Any = Depends(owner)) -> dict[str, Any]:  # noqa: B008
        assert admin is not None
        return {"items": admin.candidates(p.tenant_id, target or None)}

    @app.get("/v1/loop-c/candidates/{cid}")
    def get_candidate(cid: str, p: Any = Depends(owner)) -> dict[str, Any]:  # noqa: B008
        assert admin is not None
        return must(lambda: admin.candidate(p.tenant_id, cid))  # type: ignore[no-any-return]

    @app.post("/v1/loop-c/candidates/{cid}:approve")
    def approve(cid: str, body: ApproveBody, p: Any = Depends(owner)) -> dict[str, Any]:  # noqa: B008
        assert admin is not None
        return must(lambda: admin.approve(p.tenant_id, cid, p.principal, body.approved, body.note))  # type: ignore[no-any-return]

    @app.post("/v1/loop-c/candidates/{cid}:adopt")
    def adopt(cid: str, p: Any = Depends(owner)) -> dict[str, Any]:  # noqa: B008
        assert admin is not None
        return must(lambda: admin.adopt(p.tenant_id, cid, p.principal))  # type: ignore[no-any-return]

    @app.post("/v1/loop-c/rollback")
    def rollback(body: RollbackBody, p: Any = Depends(owner)) -> dict[str, Any]:  # noqa: B008
        assert admin is not None
        return admin.rollback(p.tenant_id, body.target, p.principal)


__all__ = ["ADMIN_ROLES", "LoopCAdmin", "OwnerMap", "UnconfiguredHeldoutEvaluator", "build_loop_c", "mount_loop_c",
           "owners_from_env"]
