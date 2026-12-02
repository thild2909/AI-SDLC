from __future__ import annotations

import csv
import io
import sqlite3
from typing import Any

from app.api.exports import neutralise
from app.auth.scopes import INVENTORY_WRITE, issue_token
from app.main import App


def test_formula_injection_guard() -> None:
    assert neutralise('=HYPERLINK("x")') == "'=HYPERLINK(\"x\")"
    assert neutralise("+1") == "'+1" and neutralise("-1") == "'-1" and neutralise("@a") == "'@a"
    assert neutralise("plain") == "plain"


def test_stock_csv(app: App, token: str, stocked: dict[str, Any]) -> None:
    app.request("PATCH", f"/items/{stocked['item']['id']}", token=token, body={"name": 'Widget, "large"'})
    r = app.request("GET", "/exports/stock.csv?warehouse=WH-1", token=token)
    assert r.status == 200 and r.headers["content-type"].startswith("text/csv")
    assert r.stream is not None
    rows = list(csv.reader(io.StringIO(r.content().decode())))
    assert rows[0] == ["sku", "name", "warehouse", "quantity", "reserved", "available", "updated_at"]
    assert rows[1][:6] == ["SKU-1", 'Widget, "large"', "WH-1", "100", "0", "100"]


def test_stock_csv_requires_read_scope(app: App, conn: sqlite3.Connection, stocked: dict[str, Any]) -> None:
    wo = issue_token(conn, user="wo", org_id=1, scopes=[INVENTORY_WRITE])
    assert app.request("GET", "/exports/stock.csv?warehouse=WH-1", token=wo).status == 403


def test_stock_csv_errors(app: App, token: str, stocked: dict[str, Any]) -> None:
    assert app.request("GET", "/exports/stock.csv?warehouse=NOPE", token=token).status == 404
    assert app.request("GET", "/exports/stock.csv?warehouse=WH-1&updated_since=yesterday", token=token).status == 422
