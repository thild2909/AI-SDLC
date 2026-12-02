from __future__ import annotations

from app.main import App


def test_valuation_total(app: App, token: str) -> None:
    app.request("POST", "/warehouses", token=token, body={"code": "WH-V", "name": "Valuation"})
    item = app.request("POST", "/items", token=token, body={"sku": "A", "name": "A", "unit_cost": "2.5"}).json()
    app.request("POST", f"/items/{item['id']}/movements", token=token,
                body={"warehouse": "WH-V", "kind": "receipt", "quantity": 4})
    body = app.request("GET", "/reports/valuation?warehouse=WH-V", token=token).json()
    assert body["total"] == 10.0
    assert body["lines"][0]["sku"] == "A"


def test_valuation_unknown_warehouse(app: App, token: str) -> None:
    assert app.request("GET", "/reports/valuation?warehouse=NOPE", token=token).status == 404
    assert app.request("GET", "/reports/valuation", token=token).status == 422
