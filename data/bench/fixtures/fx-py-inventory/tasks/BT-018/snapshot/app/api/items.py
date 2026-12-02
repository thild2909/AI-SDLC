"""Item, stock level and stock movement routes."""
from __future__ import annotations

from app.api.deps import load_warehouse, page_size
from app.auth.scopes import INVENTORY_READ, INVENTORY_WRITE
from app.http import Context, HTTPError, Request, Response, Route, json_response
from app.repositories import items as items_repo
from app.repositories import movements as movements_repo
from app.repositories import suppliers as suppliers_repo
from app.schemas.items import ItemCreate, ItemOut, ItemPatch
from app.schemas.movements import MovementCreate, MovementOut, StockOut


def list_items(ctx: Context, req: Request) -> Response:
    after = req.query.get("after", "0")
    if not after.isdigit():
        raise HTTPError(422, "invalid_after")
    limit = page_size(req, 50)
    rows = items_repo.list_items(ctx.conn, ctx.org_id, limit=limit, after_id=int(after))
    return json_response(200, {"items": [ItemOut.model_validate(i).model_dump() for i in rows],
                               "next_after": rows[-1].id if len(rows) == limit else None})


def create_item(ctx: Context, req: Request) -> Response:
    body = ItemCreate.model_validate(req.json())
    if items_repo.sku_exists(ctx.conn, ctx.org_id, body.sku):
        raise HTTPError(409, "sku_exists", body.sku)
    if body.supplier_id is not None and suppliers_repo.get_supplier(ctx.conn, ctx.org_id, body.supplier_id) is None:
        raise HTTPError(422, "unknown_supplier", body.supplier_id)
    item = items_repo.create_item(ctx.conn, ctx.org_id, body.sku, body.name, body.unit_cost, body.supplier_id)
    return json_response(201, ItemOut.model_validate(item).model_dump())


def get_item(ctx: Context, req: Request) -> Response:
    item = items_repo.get_item(ctx.conn, req.int_param("item_id"))
    if item is None:
        raise HTTPError(404, "not_found")
    return json_response(200, ItemOut.model_validate(item).model_dump())


def patch_item(ctx: Context, req: Request) -> Response:
    item = items_repo.get_item(ctx.conn, req.int_param("item_id"))
    if item is None:
        raise HTTPError(404, "not_found")
    patch = ItemPatch.model_validate(req.json())
    updated = items_repo.update_item(ctx.conn, item.id, name=patch.name, unit_cost=patch.unit_cost)
    if updated is None:
        raise HTTPError(404, "not_found")
    return json_response(200, ItemOut.model_validate(updated).model_dump())


def get_stock(ctx: Context, req: Request) -> Response:
    item = items_repo.get_item(ctx.conn, req.int_param("item_id"))
    if item is None:
        raise HTTPError(404, "not_found")
    levels = movements_repo.stock_for_item(ctx.conn, item.id)
    return json_response(200, {"items": [StockOut.model_validate(s).model_dump() for s in levels]})


def list_movements(ctx: Context, req: Request) -> Response:
    item = items_repo.get_item(ctx.conn, req.int_param("item_id"))
    if item is None:
        raise HTTPError(404, "not_found")
    rows = movements_repo.list_movements(ctx.conn, item.id)
    return json_response(200, {"items": [MovementOut.model_validate(m).model_dump() for m in rows]})


def create_movement(ctx: Context, req: Request) -> Response:
    item = items_repo.get_item(ctx.conn, req.int_param("item_id"))
    if item is None:
        raise HTTPError(404, "not_found")
    body = MovementCreate.model_validate(req.json())
    wh = load_warehouse(ctx, body.warehouse, status=422)
    if body.kind == "receipt" and body.quantity < 0:
        raise HTTPError(422, "invalid_quantity", "a receipt adds stock (quantity > 0)")
    if body.kind == "sale" and body.quantity > 0:
        raise HTTPError(422, "invalid_quantity", "a sale removes stock (quantity < 0)")
    if body.kind == "adjustment" and not body.reason:
        raise HTTPError(422, "reason_required", "adjustments need a reason")
    try:
        m = movements_repo.record_movement(ctx.conn, item.id, wh.id, body.kind, body.quantity, body.reason)
    except movements_repo.InsufficientStock as exc:
        raise HTTPError(409, "insufficient_stock", str(exc)) from exc
    return json_response(201, MovementOut.model_validate(m).model_dump())


ROUTES = [
    Route("GET", "/items", list_items, INVENTORY_READ),
    Route("POST", "/items", create_item, INVENTORY_WRITE),
    Route("GET", "/items/{item_id}", get_item, INVENTORY_READ),
    Route("PATCH", "/items/{item_id}", patch_item, INVENTORY_WRITE),
    Route("GET", "/items/{item_id}/stock", get_stock, INVENTORY_READ),
    Route("GET", "/items/{item_id}/movements", list_movements, INVENTORY_READ),
    Route("POST", "/items/{item_id}/movements", create_movement, INVENTORY_WRITE),
]
