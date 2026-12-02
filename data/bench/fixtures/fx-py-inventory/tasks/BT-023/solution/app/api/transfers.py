"""Warehouse transfer routes (docs/specs/transfers.md)."""
from __future__ import annotations

from collections.abc import Callable

from app.api.deps import load_warehouse
from app.auth.scopes import INVENTORY_READ, INVENTORY_WRITE, OPS_MANAGER
from app.http import Context, HTTPError, Request, Response, Route, json_response
from app.repositories import items as items_repo
from app.repositories import transfers as repo
from app.schemas.transfers import TransferCreate, TransferOut, TransferReceive


def _out(ctx: Context, transfer_id: int, status: int = 200) -> Response:
    t = repo.get_transfer(ctx.conn, ctx.org_id, transfer_id)
    if t is None:
        raise HTTPError(404, "not_found")
    return json_response(status, TransferOut.model_validate(t).model_dump())


def _guard(ctx: Context, req: Request, action: Callable[[int], None]) -> Response:
    tid = req.int_param("transfer_id")
    if repo.get_transfer(ctx.conn, ctx.org_id, tid) is None:
        raise HTTPError(404, "not_found")
    try:
        action(tid)
    except repo.TransferConflict as exc:
        raise HTTPError(409, "transfer_conflict", str(exc)) from exc
    except ValueError as exc:
        raise HTTPError(422, "invalid_transfer", str(exc)) from exc
    return _out(ctx, tid)


def create(ctx: Context, req: Request) -> Response:
    body = TransferCreate.model_validate(req.json())
    if items_repo.get_item(ctx.conn, ctx.org_id, body.item_id) is None:
        raise HTTPError(422, "unknown_item", body.item_id)
    src = load_warehouse(ctx, body.from_warehouse, status=422)
    dst = load_warehouse(ctx, body.to_warehouse, status=422)
    if src.id == dst.id:
        raise HTTPError(422, "same_warehouse")
    t = repo.create_transfer(ctx.conn, ctx.org_id, body.item_id, src.id, dst.id, body.quantity)
    return _out(ctx, t.id, 201)


def get(ctx: Context, req: Request) -> Response:
    return _out(ctx, req.int_param("transfer_id"))


def approve(ctx: Context, req: Request) -> Response:
    p = ctx.principal
    if p is None or OPS_MANAGER not in p.roles:
        raise HTTPError(403, "ops_manager_required")
    user = p.user
    return _guard(ctx, req, lambda tid: repo.approve(ctx.conn, ctx.org_id, tid, user))


def ship(ctx: Context, req: Request) -> Response:
    return _guard(ctx, req, lambda tid: repo.ship(ctx.conn, ctx.org_id, tid))


def receive(ctx: Context, req: Request) -> Response:
    body = TransferReceive.model_validate(req.json())
    return _guard(ctx, req, lambda tid: repo.receive(ctx.conn, ctx.org_id, tid, body.quantity_received, body.reason))


def cancel(ctx: Context, req: Request) -> Response:
    return _guard(ctx, req, lambda tid: repo.cancel(ctx.conn, ctx.org_id, tid))


ROUTES = [
    Route("POST", "/transfers", create, INVENTORY_WRITE),
    Route("GET", "/transfers/{transfer_id}", get, INVENTORY_READ),
    Route("POST", "/transfers/{transfer_id}/approve", approve, INVENTORY_WRITE),
    Route("POST", "/transfers/{transfer_id}/ship", ship, INVENTORY_WRITE),
    Route("POST", "/transfers/{transfer_id}/receive", receive, INVENTORY_WRITE),
    Route("POST", "/transfers/{transfer_id}/cancel", cancel, INVENTORY_WRITE),
]
