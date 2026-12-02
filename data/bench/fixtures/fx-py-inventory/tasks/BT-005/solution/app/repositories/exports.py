"""Row sources for bulk exports: server-side iteration in fixed-size batches (never fetchall)."""
from __future__ import annotations

import sqlite3
from collections.abc import Iterator


def iter_stock_rows(conn: sqlite3.Connection, warehouse_id: int, updated_since: str | None, *,
                    batch_size: int = 1000) -> Iterator[list[sqlite3.Row]]:
    cur = conn.execute(
        "SELECT i.sku, i.name, w.code AS warehouse, s.quantity, s.reserved, s.updated_at FROM stock_levels s "
        "JOIN items i ON i.id = s.item_id JOIN warehouses w ON w.id = s.warehouse_id "
        "WHERE s.warehouse_id = ? AND (? IS NULL OR s.updated_at >= ?) ORDER BY i.sku",
        (warehouse_id, updated_since, updated_since))
    try:
        while batch := cur.fetchmany(batch_size):
            yield batch
    finally:
        cur.close()
