"""Demo data: ``python -m app.seed [--db PATH]`` (idempotent; prints a development token for org 1)."""
from __future__ import annotations

import argparse
import sqlite3
from collections.abc import Sequence
from decimal import Decimal

from app.auth.scopes import ALL_SCOPES, OPS_MANAGER, issue_token
from app.db import connect
from app.repositories import items, movements, suppliers, warehouses
from app.repositories.base import transaction

DEV_TOKEN = "dev-org1-token"


def seed(conn: sqlite3.Connection) -> bool:
    """Insert the demo dataset unless it is already there. Returns True when data was inserted."""
    if conn.execute("SELECT 1 FROM api_tokens WHERE token = ?", (DEV_TOKEN,)).fetchone():
        return False
    with transaction(conn):
        issue_token(conn, user="dev", org_id=1, scopes=ALL_SCOPES, roles=(OPS_MANAGER,), token=DEV_TOKEN)
        whs = [warehouses.create_warehouse(conn, 1, f"WH-{n}", f"Warehouse {n}") for n in (1, 2, 3)]
        sup = [suppliers.create_supplier(conn, 1, f"Supplier {n}", name, f"s{n}@example.test")
               for n, name in enumerate(["Ana Maria Silva", "Bob Lee", "Cher"], start=1)]
        for n in range(1, 21):
            item = items.create_item(conn, 1, f"SKU-{n:04d}", f"Item {n}", Decimal(n * 137 % 1000) / 100 + Decimal("0.0125"),
                                     sup[n % len(sup)].id)
            for i, wh in enumerate(whs):
                movements.record_movement(conn, item.id, wh.id, "receipt", 10 * (n + i))
    return True


def main(argv: Sequence[str] | None = None) -> int:
    from app.settings import get_settings

    p = argparse.ArgumentParser(prog="python -m app.seed")
    p.add_argument("--db", default=None)
    ns = p.parse_args(argv)
    conn = connect(ns.db or get_settings().db_path)
    try:
        inserted = seed(conn)
    except sqlite3.OperationalError as exc:
        print(f"error: {exc} (run `python -m app.migrate up` first)")
        return 1
    print(("seeded" if inserted else "already seeded") + f"; development token: {DEV_TOKEN}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
