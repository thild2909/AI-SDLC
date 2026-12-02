"""Stock levels and stock movements. Callers must have loaded the item within the caller's org first."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass

from app.clock import now_iso
from app.repositories.base import fetch_all, fetch_one, transaction

#: movement kinds; quantity is signed (receipt > 0, sale < 0, adjustment either, with a reason)
MOVEMENT_KINDS = ("receipt", "sale", "adjustment")


class InsufficientStock(Exception):
    pass


@dataclass(frozen=True)
class StockLevel:
    warehouse: str
    quantity: int
    reserved: int

    @property
    def available(self) -> int:
        return self.quantity - self.reserved


@dataclass(frozen=True)
class Movement:
    id: int
    item_id: int
    warehouse: str
    kind: str
    quantity: int
    reason: str | None
    created_at: str


def stock_for_item(conn: sqlite3.Connection, item_id: int) -> list[StockLevel]:
    rows = fetch_all(conn, "SELECT w.code, s.quantity, s.reserved FROM stock_levels s "
                           "JOIN warehouses w ON w.id = s.warehouse_id WHERE s.item_id = ? ORDER BY w.code", (item_id,))
    return [StockLevel(r["code"], r["quantity"], r["reserved"]) for r in rows]


def list_movements(conn: sqlite3.Connection, item_id: int) -> list[Movement]:
    rows = fetch_all(conn, "SELECT m.*, w.code FROM stock_movements m JOIN warehouses w ON w.id = m.warehouse_id "
                           "WHERE m.item_id = ? ORDER BY m.id", (item_id,))
    return [Movement(r["id"], r["item_id"], r["code"], r["kind"], r["quantity"], r["reason"], r["created_at"])
            for r in rows]


def record_movement(conn: sqlite3.Connection, item_id: int, warehouse_id: int, kind: str, quantity: int,
                    reason: str | None = None) -> Movement:
    """Insert a movement and apply it to the stock level atomically; never lets ``available`` go negative."""
    with transaction(conn):
        level = fetch_one(conn, "SELECT quantity, reserved FROM stock_levels WHERE item_id = ? AND warehouse_id = ?",
                          (item_id, warehouse_id))
        qty, reserved = (level["quantity"], level["reserved"]) if level else (0, 0)
        if qty + quantity - reserved < 0:
            raise InsufficientStock(f"available {qty - reserved}, requested {-quantity}")
        now = now_iso()
        conn.execute("INSERT INTO stock_levels (item_id, warehouse_id, quantity, reserved, updated_at) "
                     "VALUES (?, ?, ?, 0, ?) ON CONFLICT (item_id, warehouse_id) "
                     "DO UPDATE SET quantity = quantity + excluded.quantity, updated_at = excluded.updated_at",
                     (item_id, warehouse_id, quantity, now))
        cur = conn.execute("INSERT INTO stock_movements (item_id, warehouse_id, kind, quantity, reason, created_at) "
                           "VALUES (?, ?, ?, ?, ?, ?)", (item_id, warehouse_id, kind, quantity, reason, now))
        movement_id = int(cur.lastrowid or 0)
    code = conn.execute("SELECT code FROM warehouses WHERE id = ?", (warehouse_id,)).fetchone()[0]
    return Movement(movement_id, item_id, code, kind, quantity, reason, now)
