"""Items (org-owned). ``unit_cost`` is an exact Decimal stored as 4-decimal TEXT."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from decimal import Decimal

from app.clock import now_iso
from app.db import legacy
from app.repositories.base import get_scoped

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
    q = legacy.Query(conn, "items").filter_by(org_id=org_id).filter(f"id > {legacy.quote(after_id)}")
    return [_row(r) for r in q.order_by("id").limit(limit).all()]


def get_item(conn: sqlite3.Connection, org_id: int, item_id: int) -> Item | None:
    r = get_scoped(conn, "items", item_id, org_id)
    return _row(r) if r else None


def create_item(conn: sqlite3.Connection, org_id: int, sku: str, name: str, unit_cost: Decimal,
                supplier_id: int | None = None) -> Item:
    new_id = legacy.insert(conn, "items", org_id=org_id, sku=sku, name=name, unit_cost=_cost(unit_cost),
                           supplier_id=supplier_id, created_at=now_iso())
    created = get_item(conn, org_id, new_id)
    assert created is not None
    return created


def update_item(conn: sqlite3.Connection, org_id: int, item_id: int, *, name: str | None = None,
                unit_cost: Decimal | None = None) -> Item | None:
    current = get_item(conn, org_id, item_id)
    if current is None:
        return None
    legacy.update(conn, "items", {"id": item_id, "org_id": org_id},
                  name=name if name is not None else current.name,
                  unit_cost=_cost(unit_cost if unit_cost is not None else current.unit_cost))
    return get_item(conn, org_id, item_id)


def sku_exists(conn: sqlite3.Connection, org_id: int, sku: str) -> bool:
    return legacy.Query(conn, "items", "1").filter_by(org_id=org_id, sku=sku).first() is not None
