"""Liveness / readiness: 200 only when the database schema is at the deploy head."""
from __future__ import annotations

from app.http import Context, Request, Response, Route, json_response
from app.migrate import current, default_head


def healthz(ctx: Context, req: Request) -> Response:
    head, cur = default_head(), current(ctx.conn)
    if cur != head:
        return json_response(503, {"status": "migrations_pending", "schema": cur, "head": head})
    return json_response(200, {"status": "ok", "schema": cur})


ROUTES = [Route("GET", "/healthz", healthz)]
