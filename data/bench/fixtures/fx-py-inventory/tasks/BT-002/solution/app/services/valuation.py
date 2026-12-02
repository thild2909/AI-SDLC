"""Stock valuation per warehouse (finance rules: exact Decimal arithmetic, round the total once, half-even)."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from decimal import ROUND_HALF_EVEN, Decimal

CENT = Decimal("0.01")


@dataclass(frozen=True)
class ValuationLine:
    sku: str
    name: str
    quantity: int
    value: Decimal  # quantity x unit_cost, unrounded


@dataclass(frozen=True)
class Valuation:
    warehouse: str
    lines: list[ValuationLine]
    total: Decimal  # sum of the unrounded line values, rounded once (ROUND_HALF_EVEN, 2 dp)


def money(value: Decimal) -> str:
    """Serialised money: a string with exactly two decimals ("1234.50")."""
    return str(value.quantize(CENT, rounding=ROUND_HALF_EVEN))


def warehouse_valuation(conn: sqlite3.Connection, org_id: int, warehouse_code: str) -> Valuation:
    rows = conn.execute(
        "SELECT i.sku, i.name, s.quantity, i.unit_cost FROM stock_levels s "
        "JOIN items i ON i.id = s.item_id JOIN warehouses w ON w.id = s.warehouse_id "
        "WHERE w.org_id = ? AND w.code = ? ORDER BY i.sku", (org_id, warehouse_code))
    lines = [ValuationLine(r["sku"], r["name"], r["quantity"], Decimal(r["quantity"]) * Decimal(r["unit_cost"]))
             for r in rows]
    total = sum((line.value for line in lines), Decimal(0)).quantize(CENT, rounding=ROUND_HALF_EVEN)
    return Valuation(warehouse_code, lines, total)
