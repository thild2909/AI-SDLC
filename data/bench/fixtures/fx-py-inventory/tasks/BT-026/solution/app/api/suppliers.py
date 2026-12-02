"""Supplier routes."""
from __future__ import annotations

from app.auth.scopes import INVENTORY_READ, INVENTORY_WRITE
from app.http import Context, HTTPError, Request, Response, Route, json_response
from app.repositories import suppliers as suppliers_repo
from app.schemas.suppliers import SupplierCreate, SupplierOut, SupplierPatch


def list_suppliers(ctx: Context, req: Request) -> Response:
    rows = suppliers_repo.list_suppliers(ctx.conn, ctx.org_id)
    return json_response(200, {"items": [SupplierOut.model_validate(s).model_dump() for s in rows]})


def create_supplier(ctx: Context, req: Request) -> Response:
    body = SupplierCreate.model_validate(req.json())
    s = suppliers_repo.create_supplier(ctx.conn, ctx.org_id, body.name, body.contact_name, body.email)
    return json_response(201, SupplierOut.model_validate(s).model_dump())


def get_supplier(ctx: Context, req: Request) -> Response:
    s = suppliers_repo.get_supplier(ctx.conn, ctx.org_id, req.int_param("supplier_id"))
    if s is None:
        raise HTTPError(404, "not_found")
    return json_response(200, SupplierOut.model_validate(s).model_dump())


def patch_supplier(ctx: Context, req: Request) -> Response:
    patch = SupplierPatch.model_validate(req.json())
    s = suppliers_repo.update_supplier(ctx.conn, ctx.org_id, req.int_param("supplier_id"), name=patch.name,
                                       contact_name=patch.contact_name, email=patch.email)
    if s is None:
        raise HTTPError(404, "not_found")
    return json_response(200, SupplierOut.model_validate(s).model_dump())


ROUTES = [
    Route("GET", "/suppliers", list_suppliers, INVENTORY_READ),
    Route("POST", "/suppliers", create_supplier, INVENTORY_WRITE),
    Route("GET", "/suppliers/{supplier_id}", get_supplier, INVENTORY_READ),
    Route("PATCH", "/suppliers/{supplier_id}", patch_supplier, INVENTORY_WRITE),
]
