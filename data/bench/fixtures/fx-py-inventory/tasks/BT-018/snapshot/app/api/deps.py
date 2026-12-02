"""Shared route helpers."""
from __future__ import annotations

from app.http import Context, HTTPError, Request
from app.repositories import warehouses as warehouses_repo
from app.repositories.warehouses import Warehouse


def load_warehouse(ctx: Context, code: str, *, status: int = 404) -> Warehouse:
    wh = warehouses_repo.get_warehouse_by_code(ctx.conn, ctx.org_id, code)
    if wh is None:
        raise HTTPError(status, "unknown_warehouse", code)
    return wh


def page_size(req: Request, default: int) -> int:
    raw = req.query.get("limit", str(default))
    if not raw.isdigit() or not 1 <= int(raw) <= 500:
        raise HTTPError(422, "invalid_limit", "limit must be an integer between 1 and 500")
    return int(raw)
