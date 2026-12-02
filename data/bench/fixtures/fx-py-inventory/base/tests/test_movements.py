from __future__ import annotations

from typing import Any

from app.main import App


def test_receipt_sale_adjustment(app: App, token: str, stocked: dict[str, Any]) -> None:
    iid = stocked["item"]["id"]
    sale = app.request("POST", f"/items/{iid}/movements", token=token,
                       body={"warehouse": "WH-1", "kind": "sale", "quantity": -30})
    assert sale.status == 201
    adj = app.request("POST", f"/items/{iid}/movements", token=token,
                      body={"warehouse": "WH-1", "kind": "adjustment", "quantity": -5, "reason": "damaged"})
    assert adj.status == 201
    stock = app.request("GET", f"/items/{iid}/stock", token=token).json()["items"]
    assert stock == [{"warehouse": "WH-1", "quantity": 65, "reserved": 0, "available": 65}]
    kinds = [m["kind"] for m in app.request("GET", f"/items/{iid}/movements", token=token).json()["items"]]
    assert kinds == ["receipt", "sale", "adjustment"]


def test_movement_rules(app: App, token: str, stocked: dict[str, Any]) -> None:
    iid = stocked["item"]["id"]
    url = f"/items/{iid}/movements"
    assert app.request("POST", url, token=token, body={"warehouse": "WH-1", "kind": "sale", "quantity": -101}).status == 409
    assert app.request("POST", url, token=token, body={"warehouse": "WH-1", "kind": "sale", "quantity": 5}).status == 422
    assert app.request("POST", url, token=token, body={"warehouse": "WH-1", "kind": "adjustment", "quantity": 1}).status == 422
    assert app.request("POST", url, token=token, body={"warehouse": "WH-9", "kind": "receipt", "quantity": 1}).status == 422
    assert app.request("POST", url, token=token, body={"warehouse": "WH-1", "kind": "theft", "quantity": 1}).status == 422
    assert app.request("POST", url, token=token, body={"warehouse": "WH-1", "kind": "receipt", "quantity": 0}).status == 422
