"""Warehouses, suppliers, items, stock levels and stock movements."""
from __future__ import annotations

import sqlite3

revision = "0001"
down_revision: str | None = None
manual = False

UP = [
    """CREATE TABLE warehouses (
        id INTEGER PRIMARY KEY,
        org_id INTEGER NOT NULL,
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        UNIQUE (org_id, code))""",
    """CREATE TABLE suppliers (
        id INTEGER PRIMARY KEY,
        org_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        contact_name TEXT NOT NULL,
        email TEXT,
        created_at TEXT NOT NULL)""",
    """CREATE TABLE items (
        id INTEGER PRIMARY KEY,
        org_id INTEGER NOT NULL,
        sku TEXT NOT NULL,
        name TEXT NOT NULL,
        unit_cost TEXT NOT NULL,
        supplier_id INTEGER REFERENCES suppliers (id),
        created_at TEXT NOT NULL,
        UNIQUE (org_id, sku))""",
    """CREATE TABLE stock_levels (
        item_id INTEGER NOT NULL REFERENCES items (id),
        warehouse_id INTEGER NOT NULL REFERENCES warehouses (id),
        quantity INTEGER NOT NULL DEFAULT 0,
        reserved INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (item_id, warehouse_id))""",
    """CREATE TABLE stock_movements (
        id INTEGER PRIMARY KEY,
        item_id INTEGER NOT NULL REFERENCES items (id),
        warehouse_id INTEGER NOT NULL REFERENCES warehouses (id),
        kind TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL)""",
    "CREATE INDEX ix_stock_levels_warehouse ON stock_levels (warehouse_id)",
    "CREATE INDEX ix_stock_movements_item ON stock_movements (item_id, id)",
]
DOWN = ["DROP TABLE stock_movements", "DROP TABLE stock_levels", "DROP TABLE items", "DROP TABLE suppliers",
        "DROP TABLE warehouses"]


def up(conn: sqlite3.Connection) -> None:
    for sql in UP:
        conn.execute(sql)


def down(conn: sqlite3.Connection) -> None:
    for sql in DOWN:
        conn.execute(sql)
