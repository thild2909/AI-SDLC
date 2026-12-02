from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from typing import Any

import pytest

from app.auth.scopes import issue_token
from app.db import connect
from app.main import App, create_app
from app.migrate import upgrade


@pytest.fixture
def conn() -> Iterator[sqlite3.Connection]:
    c = connect(":memory:")
    upgrade(c)
    yield c
    c.close()


@pytest.fixture
def app(conn: sqlite3.Connection) -> App:
    return create_app(conn)


@pytest.fixture
def token(conn: sqlite3.Connection) -> str:
    return issue_token(conn, user="alice", org_id=1)


@pytest.fixture
def stocked(app: App, token: str) -> dict[str, Any]:
    """Org 1: warehouses WH-1, WH-2; item SKU-1 (2.5000) with 100 units received into WH-1."""
    for code in ("WH-1", "WH-2"):
        assert app.request("POST", "/warehouses", token=token, body={"code": code, "name": code}).status == 201
    item = app.request("POST", "/items", token=token, body={"sku": "sku-1", "name": "Widget", "unit_cost": "2.5"}).json()
    r = app.request("POST", f"/items/{item['id']}/movements", token=token,
                    body={"warehouse": "WH-1", "kind": "receipt", "quantity": 100})
    assert r.status == 201
    return {"item": item}
