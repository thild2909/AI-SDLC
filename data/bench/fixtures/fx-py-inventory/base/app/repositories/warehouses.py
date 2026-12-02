"""Warehouses (code unique per org)."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass

from app.repositories.base import fetch_all, fetch_one


@dataclass(frozen=True)
class Warehouse:
    id: int
    org_id: int
    code: str
    name: str


def _row(r: sqlite3.Row) -> Warehouse:
    return Warehouse(r["id"], r["org_id"], r["code"], r["name"])


def list_warehouses(conn: sqlite3.Connection, org_id: int) -> list[Warehouse]:
    return [_row(r) for r in fetch_all(conn, "SELECT * FROM warehouses WHERE org_id = ? ORDER BY code", (org_id,))]


def get_warehouse_by_code(conn: sqlite3.Connection, org_id: int, code: str) -> Warehouse | None:
    r = fetch_one(conn, "SELECT * FROM warehouses WHERE org_id = ? AND code = ?", (org_id, code))
    return _row(r) if r else None


def create_warehouse(conn: sqlite3.Connection, org_id: int, code: str, name: str) -> Warehouse:
    cur = conn.execute("INSERT INTO warehouses (org_id, code, name) VALUES (?, ?, ?)", (org_id, code, name))
    return Warehouse(int(cur.lastrowid or 0), org_id, code, name)
