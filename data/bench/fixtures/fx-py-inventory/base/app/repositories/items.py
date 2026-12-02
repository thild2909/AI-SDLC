"""Items (org-owned). ``unit_cost`` is an exact Decimal stored as 4-decimal TEXT."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from decimal import Decimal

from app.clock import now_iso
from app.repositories.base import fetch_all, get_scoped

COST_QUANTUM = Decimal("0.0001")


@dataclass(frozen=True)
class Item:
    id: int
    org_id: int
    sku: str
    name: str
    unit_cost: Decimal
    supplier_id: int | None


def _row(r: sqlite3.Row) -> Item:
    return Item(r["id"], r["org_id"], r["sku"], r["name"], Decimal(r["unit_cost"]), r["supplier_id"])


def _cost(value: Decimal) -> str:
    return str(value.quantize(COST_QUANTUM))


def list_items(conn: sqlite3.Connection, org_id: int, *, limit: int = 50, after_id: int = 0) -> list[Item]:
    rows = fetch_all(conn, "SELECT * FROM items WHERE org_id = ? AND id > ? ORDER BY id LIMIT ?",
                     (org_id, after_id, limit))
    return [_row(r) for r in rows]


def get_item(conn: sqlite3.Connection, org_id: int, item_id: int) -> Item | None:
    r = get_scoped(conn, "items", item_id, org_id)
    return _row(r) if r else None


def create_item(conn: sqlite3.Connection, org_id: int, sku: str, name: str, unit_cost: Decimal,
                supplier_id: int | None = None) -> Item:
    cur = conn.execute("INSERT INTO items (org_id, sku, name, unit_cost, supplier_id, created_at) "
                       "VALUES (?, ?, ?, ?, ?, ?)", (org_id, sku, name, _cost(unit_cost), supplier_id, now_iso()))
    created = get_item(conn, org_id, int(cur.lastrowid or 0))
    assert created is not None
    return created


def update_item(conn: sqlite3.Connection, org_id: int, item_id: int, *, name: str | None = None,
                unit_cost: Decimal | None = None) -> Item | None:
    current = get_item(conn, org_id, item_id)
    if current is None:
        return None
    conn.execute("UPDATE items SET name = ?, unit_cost = ? WHERE id = ? AND org_id = ?",
                 (name if name is not None else current.name,
                  _cost(unit_cost if unit_cost is not None else current.unit_cost), item_id, org_id))
    return get_item(conn, org_id, item_id)


def sku_exists(conn: sqlite3.Connection, org_id: int, sku: str) -> bool:
    return conn.execute("SELECT 1 FROM items WHERE org_id = ? AND sku = ?", (org_id, sku)).fetchone() is not None
