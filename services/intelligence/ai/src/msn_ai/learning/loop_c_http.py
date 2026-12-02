"""Loop C lifecycle endpoints (AI HTTP admin API), complementing `evaluation.admin.mount_loop_c` (list / approve / adopt
/ rollback). Mounted by `http_api.create_app` via `mount_loop_c_lifecycle(app, deps, auth)`; tenant from the credential.

  POST /v1/loop-c/candidates {kind, target, payload, touchedPaths?}          propose (lead/admin/owner); source tenant =
                                                                             the caller's tenant only
  POST /v1/loop-c/candidates/{id}:shadow                                     proposed → shadow                (owner/admin)
  POST /v1/loop-c/candidates/{id}:shadow-results {runs, divergences?, safetyIncidents?}
                                                                             shadow traffic results (harness / service
                                                                             token; owner/admin)
  POST /v1/loop-c/candidates/{id}:evaluate                                   sealed held-out evaluation (owner/admin);
                                                                             refused (409) when no sealed evaluator
  GET  /v1/loop-c/active?target=                                             ACTIVE adopted payload of a target
                                                                             (member+; the Go model router reads
                                                                             `router_weights:<name>` here or via gRPC
                                                                             AdoptionService.GetActive)
  POST /v1/loop-c/dspy:optimize {targets?}                                   DSPy optimisation on the train split →
                                                                             dspy_program candidates (lead/admin;
                                                                             MSN_LOOP_C_DSPY_OPTIMIZE, else 503)

Every invariant stays in `LoopC` (LoopCRefused → 409, unknown candidate → 404); this layer adds no shortcut.
"""
from __future__ import annotations

from typing import Any

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

from msn_ai.evaluation.loop_c import CandidateKind, LoopCRefused

OWNER_ROLES = ("owner", "admin")
PROPOSE_ROLES = ("owner", "admin", "lead")
READ_ROLES = ("member", "lead", "admin", "approver", "auditor", "owner")


class _Body(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class ProposeBody(_Body):
    kind: CandidateKind
    target: str = Field(min_length=1, max_length=200)
    payload: dict[str, Any]
    touched_paths: list[str] = Field(default_factory=list, max_length=200)


class ShadowResultsBody(_Body):
    runs: int = Field(ge=1, le=100_000)
    divergences: int = Field(default=0, ge=0)
    safety_incidents: int = Field(default=0, ge=0)


class DspyBody(_Body):
    targets: list[str] | None = None


def active_view(adoptions: Any, loop: Any, tenant_id: str, target: str) -> dict[str, Any]:
    if adoptions is None:
        from .adopted import LoopCAdoptions

        adoptions = LoopCAdoptions(loop, ttl_s=0)
    v = adoptions.active(tenant_id, target)
    if v is None:
        return {"found": False, "target": target}
    return {"found": True, "target": v.target, "version": v.version, "candidateId": v.candidate_id, "kind": v.kind,
            "payload": v.payload, "adoptedAt": v.adopted_at}


def mount_loop_c_lifecycle(app: Any, deps: Any, auth: Any) -> None:
    from fastapi import Depends, HTTPException
    from fastapi.responses import JSONResponse

    from .dspy_bridge import dspy_enabled, run_dspy_optimization

    def loop() -> Any:
        lc = getattr(deps, "loop_c", None)
        if lc is None:
            raise HTTPException(503, "Loop C is not configured in this process")
        return lc

    def need(p: Any, roles: tuple[str, ...]) -> None:
        if not p.roles.intersection(roles):
            raise HTTPException(403, f"requires one of {', '.join(roles)}")

    if LoopCRefused not in getattr(app, "exception_handlers", {}):
        @app.exception_handler(LoopCRefused)
        async def _refused(_: Any, e: LoopCRefused) -> Any:
            return JSONResponse({"type": "about:blank", "title": "LOOP_C_REFUSED", "status": 409, "detail": str(e)},
                                409)

    def must(fn: Any) -> Any:
        try:
            return fn()
        except KeyError:
            raise HTTPException(404, "candidate not found") from None

    def dump(c: Any) -> dict[str, Any]:
        return dict(c.model_dump(mode="json"))

    @app.post("/v1/loop-c/candidates", status_code=201)
    def propose(body: ProposeBody, p: Any = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        need(p, PROPOSE_ROLES)
        c = loop().propose(p.tenant_id, body.kind, body.target, body.payload, p.principal,
                           touched_paths=body.touched_paths, source_tenants=[p.tenant_id])
        return dump(c)

    @app.post("/v1/loop-c/candidates/{cid}:shadow")
    def start_shadow(cid: str, p: Any = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        need(p, OWNER_ROLES)
        lc = loop()
        return must(lambda: dump(lc.start_shadow(p.tenant_id, cid, p.principal)))  # type: ignore[no-any-return]

    @app.post("/v1/loop-c/candidates/{cid}:shadow-results")
    def record_shadow(cid: str, body: ShadowResultsBody, p: Any = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        need(p, OWNER_ROLES)
        lc = loop()
        return must(lambda: dump(lc.record_shadow(p.tenant_id, cid, body.runs, body.divergences,  # type: ignore[no-any-return]
                                                  body.safety_incidents)))

    @app.post("/v1/loop-c/candidates/{cid}:evaluate")
    def evaluate(cid: str, p: Any = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        need(p, OWNER_ROLES)
        lc = loop()
        return must(lambda: dump(lc.evaluate(p.tenant_id, cid, p.principal)))  # type: ignore[no-any-return]

    @app.get("/v1/loop-c/active")
    def active(target: str, p: Any = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        need(p, READ_ROLES)
        if not target.strip():
            raise HTTPException(400, "target is required")
        return active_view(getattr(deps, "adoptions", None), loop(), p.tenant_id, target)

    @app.post("/v1/loop-c/dspy:optimize", status_code=201)
    def dspy_optimize(body: DspyBody | None = None, p: Any = Depends(auth)) -> dict[str, Any]:  # noqa: B008
        need(p, ("lead", "admin"))
        if not dspy_enabled(deps):
            raise HTTPException(503, "DSPy optimisation is disabled (MSN_LOOP_C_DSPY_OPTIMIZE)")
        cands, skipped = run_dspy_optimization(deps, loop(), p.tenant_id, p.principal,
                                               (body.targets if body else None) or None)
        return {"candidates": [dump(c) for c in cands], "skipped": skipped}


__all__ = ["active_view", "mount_loop_c_lifecycle"]
