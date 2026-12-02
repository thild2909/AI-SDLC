"""Warehouse routes."""
from __future__ import annotations

from app.auth.scopes import INVENTORY_READ, INVENTORY_WRITE
from app.http import Context, HTTPError, Request, Response, Route, json_response
from app.repositories import warehouses as warehouses_repo
from app.schemas.warehouses import WarehouseCreate, WarehouseOut


def list_warehouses(ctx: Context, req: Request) -> Response:
    rows = warehouses_repo.list_warehouses(ctx.conn, ctx.org_id)
    return json_response(200, {"items": [WarehouseOut.model_validate(w).model_dump() for w in rows]})


def create_warehouse(ctx: Context, req: Request) -> Response:
    body = WarehouseCreate.model_validate(req.json())
    if warehouses_repo.get_warehouse_by_code(ctx.conn, ctx.org_id, body.code) is not None:
        raise HTTPError(409, "warehouse_exists", body.code)
    wh = warehouses_repo.create_warehouse(ctx.conn, ctx.org_id, body.code, body.name)
    return json_response(201, WarehouseOut.model_validate(wh).model_dump())


ROUTES = [
    Route("GET", "/warehouses", list_warehouses, INVENTORY_READ),
    Route("POST", "/warehouses", create_warehouse, INVENTORY_WRITE),
]
