"""BT-018 hidden checks: cross-org access to every {item_id} route -> 404 without side effects; same-org unchanged."""
from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Any

import pytest

from app.auth.scopes import issue_token
from app.db import connect
from app.main import App, create_app
from app.migrate import upgrade

ROOT = Path(__file__).resolve().parents[1]
BODIES: dict[str, Any] = {"PATCH": {"name": "pwned", "unit_cost": "0.01"},
                          "PUT": {"name": "pwned", "unit_cost": "0.01"},
                          "POST": {"warehouse": "WH-A", "kind": "receipt", "quantity": 5}}


def _world() -> tuple[App, sqlite3.Connection, dict[str, Any]]:
    conn = connect(":memory:")
    upgrade(conn)
    app = create_app(conn)
    orgs: dict[str, Any] = {}
    for org, code in ((1, "A"), (2, "B")):
        tok = issue_token(conn, user=f"user-{code}", org_id=org)
        assert app.request("POST", "/warehouses", token=tok, body={"code": f"WH-{code}", "name": code}).status == 201
        items = []
        for n in range(2):
            r = app.request("POST", "/items", token=tok, body={"sku": f"S-{code}{n}", "name": f"{code}{n}", "unit_cost": "2.5"})
            assert r.status == 201
            items.append(r.json()["id"])
            app.request("POST", f"/items/{items[-1]}/movements", token=tok,
                        body={"warehouse": f"WH-{code}", "kind": "receipt", "quantity": 10})
        orgs[code] = {"token": tok, "items": items, "org": org}
    return app, conn, orgs


def _dump(conn: sqlite3.Connection) -> list[Any]:
    tables = ("items", "stock_levels", "stock_movements", "warehouses")
    return [[list(r) for r in conn.execute(f"SELECT * FROM {t} ORDER BY 1, 2")] for t in tables]


def _item_routes() -> list[tuple[str, str]]:
    routes = [(r.method, r.pattern) for r in create_app(connect(":memory:")).routes if "{item_id}" in r.pattern]
    return routes


def test_routes_enumerated() -> None:
    pats = {(m, p) for m, p in _item_routes()}
    for want in [("GET", "/items/{item_id}"), ("PATCH", "/items/{item_id}"), ("GET", "/items/{item_id}/movements"),
                 ("POST", "/items/{item_id}/movements"), ("GET", "/items/{item_id}/stock")]:
        assert want in pats, f"route {want} disappeared"


@pytest.mark.parametrize(("method", "pattern"), _item_routes())
def test_ac1_cross_org_is_404_without_side_effects(method: str, pattern: str) -> None:
    app, conn, orgs = _world()
    before = _dump(conn)
    for victim in orgs["B"]["items"]:
        url = pattern.replace("{item_id}", str(victim))
        r = app.request(method, url, token=orgs["A"]["token"], body=BODIES.get(method, {}))
        assert r.status == 404, f"{method} {url} as org A -> {r.status} {r.content()[:200]!r}"
        missing = app.request(method, pattern.replace("{item_id}", "424242"), token=orgs["A"]["token"],
                              body=BODIES.get(method, {}))
        assert (r.status, r.content()) == (missing.status, missing.content()), "must look exactly like a missing item"
    assert _dump(conn) == before, f"{method} {pattern}: org B data was modified"


def test_ac2_same_org_behaviour() -> None:
    app, conn, orgs = _world()
    a = orgs["A"]
    iid = a["items"][0]
    r = app.request("GET", f"/items/{iid}", token=a["token"])
    assert (r.status, r.json()) == (200, {"id": iid, "sku": "S-A0", "name": "A0", "unit_cost": "2.5000", "supplier_id": None})
    r = app.request("PATCH", f"/items/{iid}", token=a["token"], body={"name": "A0-renamed", "unit_cost": "3"})
    assert (r.status, r.json()["name"], r.json()["unit_cost"]) == (200, "A0-renamed", "3.0000")
    r = app.request("POST", f"/items/{iid}/movements", token=a["token"],
                    body={"warehouse": "WH-A", "kind": "sale", "quantity": -4})
    assert r.status == 201 and r.json()["quantity"] == -4 and r.json()["warehouse"] == "WH-A"
    r = app.request("GET", f"/items/{iid}/movements", token=a["token"])
    assert r.status == 200 and [m["kind"] for m in r.json()["items"]] == ["receipt", "sale"]
    r = app.request("GET", f"/items/{iid}/stock", token=a["token"])
    assert (r.status, r.json()) == (200, {"items": [{"warehouse": "WH-A", "quantity": 6, "reserved": 0, "available": 6}]})
    r = app.request("GET", "/items", token=a["token"])
    assert [i["sku"] for i in r.json()["items"]] == ["S-A0", "S-A1"]
    assert app.request("GET", "/items/999", token=a["token"]).status == 404
    # the movement endpoint still refuses another org's warehouse code for an own item
    r = app.request("POST", f"/items/{iid}/movements", token=a["token"],
                    body={"warehouse": "WH-B", "kind": "receipt", "quantity": 1})
    assert r.status == 422


def test_ac3_route_enumerating_test_exists() -> None:
    hits = [p for p in (ROOT / "tests").rglob("test_*.py")
            if ".routes" in (t := p.read_text(encoding="utf-8")) and "{item_id}" in t]
    assert hits, "add a test under tests/ that iterates over app.routes with an {item_id} param"
