from __future__ import annotations

import sqlite3
from typing import Any

import pytest

from app.auth.scopes import OPS_MANAGER, issue_token
from app.main import App


@pytest.fixture
def setup(app: App, conn: sqlite3.Connection, token: str) -> dict[str, Any]:
    for code in ("WH-1", "WH-2"):
        app.request("POST", "/warehouses", token=token, body={"code": code, "name": code})
    item = app.request("POST", "/items", token=token, body={"sku": "T-1", "name": "t", "unit_cost": "1"}).json()
    app.request("POST", f"/items/{item['id']}/movements", token=token,
                body={"warehouse": "WH-1", "kind": "receipt", "quantity": 2000})
    return {"item": item["id"], "manager": issue_token(conn, user="mgr", org_id=1, roles=[OPS_MANAGER])}


def _available(app: App, token: str, item: int) -> dict[str, int]:
    return {s["warehouse"]: s["available"] for s in app.request("GET", f"/items/{item}/stock", token=token).json()["items"]}


def _new(app: App, token: str, item: int, qty: int) -> int:
    r = app.request("POST", "/transfers", token=token,
                    body={"item_id": item, "from_warehouse": "WH-1", "to_warehouse": "WH-2", "quantity": qty})
    assert r.status == 201 and r.json()["status"] == "draft"
    return int(r.json()["id"])


def test_ship_and_partial_receipt(app: App, token: str, setup: dict[str, Any]) -> None:
    item = setup["item"]
    tid = _new(app, token, item, 50)
    assert app.request("POST", f"/transfers/{tid}/ship", token=token).json()["status"] == "shipped"
    assert _available(app, token, item) == {"WH-1": 1950}
    assert app.request("POST", f"/transfers/{tid}/receive", token=token, body={"quantity_received": 48}).status == 422
    r = app.request("POST", f"/transfers/{tid}/receive", token=token, body={"quantity_received": 48, "reason": "damaged"})
    assert r.status == 200 and r.json()["status"] == "received"
    assert _available(app, token, item) == {"WH-1": 1950, "WH-2": 48}
    losses = [m for m in app.request("GET", f"/items/{item}/movements", token=token).json()["items"]
              if m["kind"] == "transfer_loss"]
    assert [(m["quantity"], m["reason"]) for m in losses] == [(-2, "damaged")]


def test_large_transfer_needs_ops_manager(app: App, token: str, setup: dict[str, Any]) -> None:
    tid = _new(app, token, setup["item"], 1500)
    assert app.request("POST", f"/transfers/{tid}/ship", token=token).status == 409
    assert app.request("POST", f"/transfers/{tid}/approve", token=token).status == 403
    assert app.request("POST", f"/transfers/{tid}/approve", token=setup["manager"]).json()["status"] == "approved"
    assert app.request("POST", f"/transfers/{tid}/ship", token=token).status == 200


def test_cancel_only_before_shipping(app: App, token: str, setup: dict[str, Any]) -> None:
    tid = _new(app, token, setup["item"], 5)
    assert app.request("POST", f"/transfers/{tid}/cancel", token=token).json()["status"] == "cancelled"
    assert app.request("POST", f"/transfers/{tid}/ship", token=token).status == 409
    tid = _new(app, token, setup["item"], 5)
    app.request("POST", f"/transfers/{tid}/ship", token=token)
    assert app.request("POST", f"/transfers/{tid}/cancel", token=token).status == 409
