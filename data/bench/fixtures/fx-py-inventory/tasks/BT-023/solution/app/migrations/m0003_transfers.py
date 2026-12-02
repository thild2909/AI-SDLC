"""Warehouse transfers (draft -> approved -> shipped -> received | cancelled)."""
from __future__ import annotations

import sqlite3

revision = "0003"
down_revision: str | None = "0002"
manual = False


def up(conn: sqlite3.Connection) -> None:
    conn.execute("""CREATE TABLE transfers (
        id INTEGER PRIMARY KEY,
        org_id INTEGER NOT NULL,
        item_id INTEGER NOT NULL REFERENCES items (id),
        from_warehouse_id INTEGER NOT NULL REFERENCES warehouses (id),
        to_warehouse_id INTEGER NOT NULL REFERENCES warehouses (id),
        quantity INTEGER NOT NULL CHECK (quantity > 0),
        quantity_received INTEGER,
        status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'shipped', 'received', 'cancelled')),
        approved_by TEXT,
        loss_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL)""")
    conn.execute("CREATE INDEX ix_transfers_org ON transfers (org_id, id)")


def down(conn: sqlite3.Connection) -> None:
    conn.execute("DROP TABLE transfers")
