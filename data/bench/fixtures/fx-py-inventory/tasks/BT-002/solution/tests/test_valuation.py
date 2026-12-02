from __future__ import annotations

from app.main import App


def _receive(app: App, token: str, sku: str, cost: str, qty: int) -> None:
    item = app.request("POST", "/items", token=token, body={"sku": sku, "name": sku, "unit_cost": cost}).json()
    r = app.request("POST", f"/items/{item['id']}/movements", token=token,
                    body={"warehouse": "WH-V", "kind": "receipt", "quantity": qty})
    assert r.status == 201


def test_valuation_money_strings_rounded_once(app: App, token: str) -> None:
    app.request("POST", "/warehouses", token=token, body={"code": "WH-V", "name": "Valuation"})
    _receive(app, token, "A", "0.0050", 1)   # 0.005
    _receive(app, token, "B", "1.0010", 3)   # 3.003
    body = app.request("GET", "/reports/valuation?warehouse=WH-V", token=token).json()
    assert body["total"] == "3.01"          # 3.008 rounded once
    assert [(x["sku"], x["value"]) for x in body["lines"]] == [("A", "0.00"), ("B", "3.00")]


def test_valuation_unknown_warehouse(app: App, token: str) -> None:
    assert app.request("GET", "/reports/valuation?warehouse=NOPE", token=token).status == 404
    assert app.request("GET", "/reports/valuation", token=token).status == 422
