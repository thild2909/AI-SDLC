"""Stock valuation per warehouse."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass


@dataclass(frozen=True)
class ValuationLine:
    sku: str
    name: str
    quantity: int
    value: float  # quantity x unit_cost, rounded to cents


@dataclass(frozen=True)
class Valuation:
    warehouse: str
    lines: list[ValuationLine]
    total: float


def warehouse_valuation(conn: sqlite3.Connection, org_id: int, warehouse_code: str) -> Valuation:
    rows = conn.execute(
        "SELECT i.sku, i.name, s.quantity, i.unit_cost FROM stock_levels s "
        "JOIN items i ON i.id = s.item_id JOIN warehouses w ON w.id = s.warehouse_id "
        "WHERE w.org_id = ? AND w.code = ? ORDER BY i.sku", (org_id, warehouse_code))
    lines = [ValuationLine(r["sku"], r["name"], r["quantity"], round(r["quantity"] * float(r["unit_cost"]), 2))
             for r in rows]
    total = round(sum(line.value for line in lines), 2)
    return Valuation(warehouse_code, lines, total)
