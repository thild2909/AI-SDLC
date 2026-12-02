from __future__ import annotations

import sqlite3
from typing import Any

from app.auth.scopes import INVENTORY_READ, issue_token
from app.main import App


def test_auth_required(app: App) -> None:
    assert app.request("GET", "/items").status == 401
    assert app.request("GET", "/items", token="nope").status == 401


def test_scope_required(app: App, conn: sqlite3.Connection) -> None:
    ro = issue_token(conn, user="ro", org_id=1, scopes=[INVENTORY_READ])
    assert app.request("GET", "/items", token=ro).status == 200
    assert app.request("POST", "/items", token=ro, body={"sku": "a", "name": "a", "unit_cost": "1"}).status == 403


def test_create_get_patch_item(app: App, token: str, stocked: dict[str, Any]) -> None:
    item = stocked["item"]
    assert item["sku"] == "SKU-1"
    assert item["unit_cost"] == "2.5000"
    r = app.request("GET", f"/items/{item['id']}", token=token)
    assert r.status == 200 and r.json() == item
    r = app.request("PATCH", f"/items/{item['id']}", token=token, body={"name": "Widget XL", "unit_cost": "3.1"})
    assert r.status == 200
    assert r.json()["name"] == "Widget XL" and r.json()["unit_cost"] == "3.1000"


def test_item_validation(app: App, token: str) -> None:
    r = app.request("POST", "/items", token=token, body={"sku": "", "name": "x", "unit_cost": "1.00001"})
    assert r.status == 422
    locs = {e["loc"] for e in r.json()["detail"]}
    assert locs == {"sku", "unit_cost"}
    assert app.request("POST", "/items", token=token, body={"sku": "x", "name": "x", "unit_cost": "1", "bogus": 1}).status == 422


def test_duplicate_sku(app: App, token: str, stocked: dict[str, Any]) -> None:
    r = app.request("POST", "/items", token=token, body={"sku": "SKU-1", "name": "again", "unit_cost": "1"})
    assert r.status == 409


def test_list_items_paging(app: App, token: str) -> None:
    for n in range(5):
        app.request("POST", "/items", token=token, body={"sku": f"P-{n}", "name": "p", "unit_cost": "1"})
    first = app.request("GET", "/items?limit=3", token=token).json()
    assert [i["sku"] for i in first["items"]] == ["P-0", "P-1", "P-2"]
    rest = app.request("GET", f"/items?limit=3&after={first['next_after']}", token=token).json()
    assert [i["sku"] for i in rest["items"]] == ["P-3", "P-4"] and rest["next_after"] is None


def test_unknown_item_is_404(app: App, token: str) -> None:
    assert app.request("GET", "/items/999", token=token).status == 404
    assert app.request("GET", "/items/abc", token=token).status == 404
