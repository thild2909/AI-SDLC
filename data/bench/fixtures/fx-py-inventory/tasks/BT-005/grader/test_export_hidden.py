"""BT-005 hidden checks: GET /exports/stock.csv content (byte-exact), scoping, auth, streaming."""
from __future__ import annotations

import sqlite3

import pytest

from app.auth.scopes import INVENTORY_WRITE, REPORTS_READ, issue_token
from app.db import connect
from app.main import App, create_app
from app.migrate import upgrade

ROWS = [  # org, warehouse, sku, name, unit_cost, quantity, reserved, updated_at
    (1, "WH-2", "B-200", "Bolt, hex M8", "0.1200", 500, 20, "2026-01-01T08:00:00Z"),
    (1, "WH-2", "A-100", 'Anchor "heavy"', "1.5000", 40, 0, "2026-01-03T10:30:00Z"),
    (1, "WH-2", "C-300", '=HYPERLINK("x")', "2.0000", 7, 2, "2026-01-02T00:00:00Z"),
    (1, "WH-2", "-D-400", "+44 adapter", "3.0000", 0, 0, "2026-01-04T12:00:00Z"),
    (1, "WH-2", "E-500", "Multi\nline", "4.0000", 3, 1, "2026-01-01T23:59:59Z"),
    (1, "WH-2", "F-600", "@admin cable", "5.0000", 12, 12, "2026-01-05T00:00:00Z"),
    (1, "WH-2", "G-700", "Plain gasket", "6.0000", 1, 0, "2026-01-02T00:00:01Z"),
    (1, "WH-1", "A-100", 'Anchor "heavy"', "1.5000", 999, 0, "2026-01-03T10:30:00Z"),  # other warehouse
    (2, "WH-2", "Z-900", "Other org", "1.0000", 5, 0, "2026-01-03T00:00:00Z"),  # other org, same code
]

EXPECTED_ALL = (
    "sku,name,warehouse,quantity,reserved,available,updated_at\r\n"
    "'-D-400,'+44 adapter,WH-2,0,0,0,2026-01-04T12:00:00Z\r\n"
    "A-100,\"Anchor \"\"heavy\"\"\",WH-2,40,0,40,2026-01-03T10:30:00Z\r\n"
    "B-200,\"Bolt, hex M8\",WH-2,500,20,480,2026-01-01T08:00:00Z\r\n"
    "C-300,\"'=HYPERLINK(\"\"x\"\")\",WH-2,7,2,5,2026-01-02T00:00:00Z\r\n"
    "E-500,\"Multi\nline\",WH-2,3,1,2,2026-01-01T23:59:59Z\r\n"
    "F-600,'@admin cable,WH-2,12,12,0,2026-01-05T00:00:00Z\r\n"
    "G-700,Plain gasket,WH-2,1,0,1,2026-01-02T00:00:01Z\r\n"
).encode()

EXPECTED_SINCE = (
    "sku,name,warehouse,quantity,reserved,available,updated_at\r\n"
    "'-D-400,'+44 adapter,WH-2,0,0,0,2026-01-04T12:00:00Z\r\n"
    "A-100,\"Anchor \"\"heavy\"\"\",WH-2,40,0,40,2026-01-03T10:30:00Z\r\n"
    "C-300,\"'=HYPERLINK(\"\"x\"\")\",WH-2,7,2,5,2026-01-02T00:00:00Z\r\n"
    "F-600,'@admin cable,WH-2,12,12,0,2026-01-05T00:00:00Z\r\n"
    "G-700,Plain gasket,WH-2,1,0,1,2026-01-02T00:00:01Z\r\n"
).encode()


def _seed(conn: sqlite3.Connection) -> None:
    whs: dict[tuple[int, str], int] = {}
    for org, wh, sku, name, cost, qty, reserved, ts in ROWS:
        if (org, wh) not in whs:
            whs[(org, wh)] = int(conn.execute("INSERT INTO warehouses (org_id, code, name) VALUES (?, ?, ?)",
                                              (org, wh, wh)).lastrowid or 0)
        row = conn.execute("SELECT id FROM items WHERE org_id = ? AND sku = ?", (org, sku)).fetchone()
        item = row[0] if row else conn.execute(
            "INSERT INTO items (org_id, sku, name, unit_cost, created_at) VALUES (?, ?, ?, ?, ?)",
            (org, sku, name, cost, "2026-01-01T00:00:00Z")).lastrowid
        conn.execute("INSERT INTO stock_levels (item_id, warehouse_id, quantity, reserved, updated_at) "
                     "VALUES (?, ?, ?, ?, ?)", (item, whs[(org, wh)], qty, reserved, ts))


@pytest.fixture
def env() -> tuple[App, sqlite3.Connection]:
    conn = connect(":memory:")
    upgrade(conn)
    _seed(conn)
    return create_app(conn), conn


def test_ac1_wh2_body_byte_exact(env: tuple[App, sqlite3.Connection]) -> None:
    app, conn = env
    r = app.request("GET", "/exports/stock.csv?warehouse=WH-2", token=issue_token(conn, user="u", org_id=1))
    assert r.status == 200
    assert r.headers.get("content-type", "").startswith("text/csv")
    assert r.content() == EXPECTED_ALL


def test_updated_since_filter_utc_and_offset(env: tuple[App, sqlite3.Connection]) -> None:
    app, conn = env
    tok = issue_token(conn, user="u", org_id=1)
    for since in ("2026-01-02T00:00:00Z", "2026-01-02T01:00:00%2B01:00"):
        r = app.request("GET", f"/exports/stock.csv?warehouse=WH-2&updated_since={since}", token=tok)
        assert r.status == 200, since
        assert r.content() == EXPECTED_SINCE, since
    assert app.request("GET", "/exports/stock.csv?warehouse=WH-2&updated_since=not-a-date", token=tok).status == 422


def test_ac3_scope_and_auth(env: tuple[App, sqlite3.Connection]) -> None:
    app, conn = env
    assert app.request("GET", "/exports/stock.csv?warehouse=WH-2").status == 401
    for scopes in ([INVENTORY_WRITE], [REPORTS_READ]):
        tok = issue_token(conn, user="w", org_id=1, scopes=scopes)
        assert app.request("GET", "/exports/stock.csv?warehouse=WH-2", token=tok).status == 403


def test_unknown_warehouse_is_404_and_orgs_are_isolated(env: tuple[App, sqlite3.Connection]) -> None:
    app, conn = env
    tok = issue_token(conn, user="u", org_id=1)
    assert app.request("GET", "/exports/stock.csv?warehouse=WH-9", token=tok).status == 404
    other = app.request("GET", "/exports/stock.csv?warehouse=WH-2", token=issue_token(conn, user="o", org_id=2))
    assert other.content().count(b"\r\n") == 2 and b"Z-900" in other.content()


def test_response_is_streamed(env: tuple[App, sqlite3.Connection]) -> None:
    app, conn = env
    r = app.request("GET", "/exports/stock.csv?warehouse=WH-2", token=issue_token(conn, user="u", org_id=1))
    assert r.stream is not None, "the export must be returned as a streamed body (Response.stream)"
    first = next(iter(r.stream))
    assert isinstance(first, bytes) and first.startswith(b"sku,name,warehouse,")
