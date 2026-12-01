"""FastAPI HTTP surface of the AI service (MSN_HTTP_PORT, default 8090).

* `/healthz` (liveness), `/readyz` (Postgres + memory store reachable)
* Memory / skills admin endpoints of docs/08 §9 used by the console (services/console/lib/server/ai.ts):
  `GET /v1/memory?q=&domain=&status=&projectId=&limit=`, `GET /v1/memory/{id}:explain`,
  `POST /v1/memory/{id}:transition {to, reason}`, `POST /v1/memory:forget {ids, reason, hard}`,
  `GET /v1/memory/metrics`, `GET /v1/skills`.

Auth mirrors the platform: `Authorization: Bearer <token>` resolved through `MSN_AUTH_DEV_TOKENS`
(`token=tenant:principal:role1|role2,…`, local/dev/test only) or `MSN_SERVICE_TOKEN` + `x-msn-tenant`. The tenant
always comes from the token, never from the query. Reads: any role; transition: lead/admin/approver; forget: admin.
Memory content is untrusted data and is returned as text only.
"""
from __future__ import annotations

import logging
import os
import threading
from dataclasses import dataclass
from typing import Any

from pydantic import BaseModel

log = logging.getLogger("msn_ai.http")

_ROLE_MAP = {"approver": "reviewer", "auditor": "reviewer", "viewer": "reviewer", "member": "developer",
             "lead": "orchestrator", "admin": "orchestrator", "platform-admin": "orchestrator"}


@dataclass(frozen=True)
class Principal:
    tenant_id: str
    principal: str
    roles: frozenset[str]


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


def create_app(deps: Any) -> Any:
    from fastapi import Depends, FastAPI, Header, HTTPException, Query
    from fastapi.responses import JSONResponse

    from msn_ai.core.vocabulary import AgentRole
    from msn_ai.memory.errors import MemoryError as MemErr
    from msn_ai.memory.store.types import ProjectVisible, UnitFilter
    from msn_ai.memory.types import LifecycleStatus, MemoryActor, MemoryDomain, SelectIds

    env = os.environ.get("MSN_ENV", "local")
    dev_tokens = parse_dev_tokens(os.environ.get("MSN_AUTH_DEV_TOKENS", "")) if env in ("local", "dev", "test") else {}
    service_token = os.environ.get("MSN_SERVICE_TOKEN", "")
    app = FastAPI(title="msn-ai", version="0.1.0")

    def auth(authorization: str = Header(default=""), x_msn_tenant: str = Header(default="")) -> Principal:
        tok = authorization.removeprefix("Bearer ").strip() if authorization.startswith("Bearer ") else ""
        if tok and tok in dev_tokens:
            return dev_tokens[tok]
        if tok and service_token and tok == service_token and x_msn_tenant:
            return Principal(x_msn_tenant, "service:platform", frozenset({"admin"}))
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

    @app.get("/v1/memory")
    def search(q: str = "", domain: str = "", status: str = "", projectId: str = "",
               limit: int = Query(50, ge=1, le=500), p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008 - FastAPI dependency injection
        f = UnitFilter(limit=None)
        if domain:
            f = f.with_(domains=[MemoryDomain(domain)])
        if status:
            f = f.with_(statuses=[LifecycleStatus(status)])
        if projectId:
            f = f.with_(project=ProjectVisible(projectId))
        rows = deps.memory_manager.store.query(p.tenant_id, f)
        if q:
            ql = q.lower()
            rows = [r for r in rows if ql in r.subject.lower() or ql in (r.text or "").lower()]
        rows = rows[:limit]
        return {"items": [summary(deps.memory_manager.view(r)) for r in rows], "nextCursor": None}

    @app.get("/v1/memory/metrics")
    def metrics(p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008 - FastAPI dependency injection
        return {"precisionAtK": None, "accuracy": None, "staleness": None, "utility": None, "isolationViolations": None}

    @app.get("/v1/memory/{memory_id}:explain")
    def explain(memory_id: str, p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008 - FastAPI dependency injection
        a = actor(p)
        unit = deps.memory_manager.get(a, memory_id)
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

    @app.get("/v1/skills")
    def skills(p: Principal = Depends(auth)) -> dict[str, Any]:  # noqa: B008 - FastAPI dependency injection
        store = deps.memory_manager.store
        rows = store.list_skills(p.tenant_id) if hasattr(store, "list_skills") else []
        return {"items": [r.model_dump(mode="json") for r in rows], "nextCursor": None}

    return app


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
