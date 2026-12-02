"""Stock levels and stock movements. Callers must have loaded the item within the caller's org first."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass

from app.clock import now_iso
from app.db import legacy
from app.repositories.base import transaction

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
    rows = (legacy.Query(conn, "stock_levels s", "w.code, s.quantity, s.reserved")
            .join("JOIN warehouses w ON w.id = s.warehouse_id")
            .filter(f"s.item_id = {legacy.quote(item_id)}").order_by("w.code").all())
    return [StockLevel(r["code"], r["quantity"], r["reserved"]) for r in rows]


def list_movements(conn: sqlite3.Connection, item_id: int) -> list[Movement]:
    rows = (legacy.Query(conn, "stock_movements m", "m.*, w.code")
            .join("JOIN warehouses w ON w.id = m.warehouse_id")
            .filter(f"m.item_id = {legacy.quote(item_id)}").order_by("m.id").all())
    return [Movement(r["id"], r["item_id"], r["code"], r["kind"], r["quantity"], r["reason"], r["created_at"])
            for r in rows]


def record_movement(conn: sqlite3.Connection, item_id: int, warehouse_id: int, kind: str, quantity: int,
                    reason: str | None = None) -> Movement:
    """Insert a movement and apply it to the stock level atomically; never lets ``available`` go negative."""
    with transaction(conn):
        level = (legacy.Query(conn, "stock_levels", "quantity, reserved")
                 .filter_by(item_id=item_id, warehouse_id=warehouse_id).first())
        qty, reserved = (level["quantity"], level["reserved"]) if level else (0, 0)
        if qty + quantity - reserved < 0:
            raise InsufficientStock(f"available {qty - reserved}, requested {-quantity}")
        now = now_iso()
        legacy.raw(conn, "INSERT INTO stock_levels (item_id, warehouse_id, quantity, reserved, updated_at) "
                         "VALUES ({item_id}, {warehouse_id}, {quantity}, 0, {now}) ON CONFLICT (item_id, warehouse_id) "
                         "DO UPDATE SET quantity = quantity + excluded.quantity, updated_at = excluded.updated_at",
                   item_id=item_id, warehouse_id=warehouse_id, quantity=quantity, now=now)
        movement_id = legacy.insert(conn, "stock_movements", item_id=item_id, warehouse_id=warehouse_id, kind=kind,
                                    quantity=quantity, reason=reason, created_at=now)
    wh = legacy.get(conn, "warehouses", warehouse_id)
    assert wh is not None
    return Movement(movement_id, item_id, wh["code"], kind, quantity, reason, now)
