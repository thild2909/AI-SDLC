"""Cross-org access: every route with an {item_id} must hide other organisations' items (404, no side effects)."""
from __future__ import annotations

import sqlite3
from typing import Any

import pytest

from app.auth.scopes import issue_token
from app.main import App, create_app

BODIES: dict[str, Any] = {"PATCH": {"name": "pwned"},
                          "POST": {"warehouse": "WH-A", "kind": "receipt", "quantity": 5}}


def _item_routes() -> list[tuple[str, str]]:
    import app.db

    routes = create_app(app.db.connect(":memory:")).routes
    found = [(r.method, r.pattern) for r in routes if "{item_id}" in r.pattern]
    assert found, "no {item_id} routes found"
    return found


def _snapshot(conn: sqlite3.Connection, org_id: int) -> list[Any]:
    return [list(r) for r in conn.execute(
        "SELECT i.*, s.quantity, s.reserved, (SELECT count(*) FROM stock_movements m WHERE m.item_id = i.id) "
        "FROM items i LEFT JOIN stock_levels s ON s.item_id = i.id WHERE i.org_id = ? ORDER BY i.id", (org_id,))]


@pytest.fixture
def two_orgs(app: App, conn: sqlite3.Connection) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for org, code in ((1, "A"), (2, "B")):
        tok = issue_token(conn, user=f"user-{code}", org_id=org)
        app.request("POST", "/warehouses", token=tok, body={"code": f"WH-{code}", "name": code})
        item = app.request("POST", "/items", token=tok, body={"sku": f"S-{code}", "name": code, "unit_cost": "1"}).json()
        app.request("POST", f"/items/{item['id']}/movements", token=tok,
                    body={"warehouse": f"WH-{code}", "kind": "receipt", "quantity": 10})
        out[code] = {"token": tok, "item": item["id"]}
    return out


@pytest.mark.parametrize(("method", "pattern"), _item_routes())
def test_cross_org_item_access_is_404(app: App, conn: sqlite3.Connection, two_orgs: dict[str, Any],
                                      method: str, pattern: str) -> None:
    before = _snapshot(conn, 2)
    url = pattern.replace("{item_id}", str(two_orgs["B"]["item"]))
    r = app.request(method, url, token=two_orgs["A"]["token"], body=BODIES.get(method))
    assert r.status == 404, f"{method} {pattern}: {r.status}"
    assert _snapshot(conn, 2) == before
