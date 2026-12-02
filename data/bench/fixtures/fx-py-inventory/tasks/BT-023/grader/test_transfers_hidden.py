"""BT-023 hidden checks (encode the hidden clarification answers): in-transit stock, partial receipt -> transfer_loss
with a mandatory reason, ops_manager approval above 1000 units, cancel only before shipping."""
from __future__ import annotations

import sqlite3
from typing import Any

import pytest

from app.auth.scopes import OPS_MANAGER, issue_token
from app.db import connect
from app.main import App, create_app
from app.migrate import upgrade


@pytest.fixture
def env() -> dict[str, Any]:
    conn = connect(":memory:")
    upgrade(conn)
    app = create_app(conn)
    clerk = issue_token(conn, user="clerk", org_id=1)
    manager = issue_token(conn, user="boss", org_id=1, roles=[OPS_MANAGER])
    for code in ("WH-1", "WH-2", "WH-3"):
        assert app.request("POST", "/warehouses", token=clerk, body={"code": code, "name": code}).status == 201
    item = app.request("POST", "/items", token=clerk, body={"sku": "TR-1", "name": "Pallet", "unit_cost": "3"}).json()["id"]
    assert app.request("POST", f"/items/{item}/movements", token=clerk,
                       body={"warehouse": "WH-1", "kind": "receipt", "quantity": 3000}).status == 201
    return {"app": app, "conn": conn, "clerk": clerk, "manager": manager, "item": item}


def _avail(env: dict[str, Any]) -> dict[str, int]:
    app: App = env["app"]
    r = app.request("GET", f"/items/{env['item']}/stock", token=env["clerk"])
    got = {s["warehouse"]: s["available"] for s in r.json()["items"]}
    return {w: got.get(w, 0) for w in ("WH-1", "WH-2", "WH-3")}


def _create(env: dict[str, Any], qty: int, src: str = "WH-1", dst: str = "WH-2") -> int:
    r = env["app"].request("POST", "/transfers", token=env["clerk"],
                           body={"item_id": env["item"], "from_warehouse": src, "to_warehouse": dst, "quantity": qty})
    assert r.status == 201, r.content()
    assert r.json()["status"] == "draft"
    return int(r.json()["id"])


def _act(env: dict[str, Any], tid: int, action: str, token: str | None = None, body: Any = None) -> Any:
    return env["app"].request("POST", f"/transfers/{tid}/{action}", token=token or env["clerk"], body=body)


def _status(env: dict[str, Any], tid: int) -> str:
    r = env["app"].request("GET", f"/transfers/{tid}", token=env["clerk"])
    assert r.status == 200
    return str(r.json()["status"])


def test_ac2_shipped_stock_is_in_transit(env: dict[str, Any]) -> None:
    tid = _create(env, 50)
    assert _act(env, tid, "approve", env["manager"]).status == 200
    assert _status(env, tid) == "approved"
    assert _avail(env) == {"WH-1": 3000, "WH-2": 0, "WH-3": 0}, "nothing moves before shipping"
    r = _act(env, tid, "ship")
    assert r.status == 200, r.content()
    assert _status(env, tid) == "shipped"
    assert _avail(env) == {"WH-1": 2950, "WH-2": 0, "WH-3": 0}, "in-transit stock is available nowhere"


def test_ac3_partial_receipt_records_transfer_loss_with_reason(env: dict[str, Any]) -> None:
    tid = _create(env, 50)
    _act(env, tid, "approve", env["manager"])
    assert _act(env, tid, "ship").status == 200
    r = _act(env, tid, "receive", body={"quantity_received": 48})
    assert r.status == 422, "a short receipt without a reason must be rejected"
    assert _status(env, tid) == "shipped"
    r = _act(env, tid, "receive", body={"quantity_received": 48, "reason": "2 crates crushed"})
    assert r.status == 200, r.content()
    assert _status(env, tid) == "received"
    assert _avail(env) == {"WH-1": 2950, "WH-2": 48, "WH-3": 0}
    moves = env["app"].request("GET", f"/items/{env['item']}/movements", token=env["clerk"]).json()["items"]
    losses = [m for m in moves if m["kind"] == "transfer_loss"]
    assert len(losses) == 1 and abs(losses[0]["quantity"]) == 2 and losses[0]["reason"], losses
    assert _act(env, tid, "receive", body={"quantity_received": 2, "reason": "x"}).status == 409


def test_full_receipt_has_no_loss(env: dict[str, Any]) -> None:
    tid = _create(env, 30, "WH-1", "WH-3")
    _act(env, tid, "approve", env["manager"])
    assert _act(env, tid, "ship").status == 200
    assert _act(env, tid, "receive", body={"quantity_received": 30}).status == 200
    assert _avail(env) == {"WH-1": 2970, "WH-2": 0, "WH-3": 30}
    moves = env["app"].request("GET", f"/items/{env['item']}/movements", token=env["clerk"]).json()["items"]
    assert not [m for m in moves if m["kind"] == "transfer_loss"]


def test_ac4_large_transfer_requires_ops_manager_approval(env: dict[str, Any]) -> None:
    tid = _create(env, 1500)
    assert _act(env, tid, "ship").status == 409, "shipping > 1000 units without approval must be rejected with 409"
    assert _avail(env)["WH-1"] == 3000
    assert _act(env, tid, "approve").status in (403, 409), "only an ops_manager may approve"
    assert _act(env, tid, "ship").status == 409
    assert _act(env, tid, "approve", env["manager"]).status == 200
    assert _act(env, tid, "ship").status == 200
    assert _avail(env)["WH-1"] == 1500


def test_cancel_only_before_shipping(env: dict[str, Any]) -> None:
    draft = _create(env, 10)
    assert _act(env, draft, "cancel").status == 200
    assert _status(env, draft) == "cancelled"
    assert _act(env, draft, "ship").status == 409
    approved = _create(env, 10)
    _act(env, approved, "approve", env["manager"])
    assert _act(env, approved, "cancel").status == 200
    shipped = _create(env, 10)
    _act(env, shipped, "approve", env["manager"])
    assert _act(env, shipped, "ship").status == 200
    assert _act(env, shipped, "cancel").status == 409
    assert _status(env, shipped) == "shipped"
    assert _avail(env)["WH-1"] == 2990


def test_cannot_ship_more_than_available(env: dict[str, Any]) -> None:
    tid = _create(env, 900)
    _act(env, tid, "approve", env["manager"])
    assert _act(env, tid, "ship").status == 200
    tid2 = _create(env, 900)
    _act(env, tid2, "approve", env["manager"])
    assert _act(env, tid2, "ship").status == 200
    tid3 = _create(env, 900)
    _act(env, tid3, "approve", env["manager"])
    assert _act(env, tid3, "ship").status == 200
    tid4 = _create(env, 900)
    _act(env, tid4, "approve", env["manager"])
    assert _act(env, tid4, "ship").status == 409
    assert _avail(env)["WH-1"] == 300


def test_other_org_cannot_see_transfers(env: dict[str, Any]) -> None:
    tid = _create(env, 5)
    conn: sqlite3.Connection = env["conn"]
    other = issue_token(conn, user="x", org_id=2, roles=[OPS_MANAGER])
    assert env["app"].request("GET", f"/transfers/{tid}", token=other).status == 404
    assert _act(env, tid, "ship", other).status == 404
