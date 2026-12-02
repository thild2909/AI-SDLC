"""Warehouses (code unique per org)."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass

from app.db import legacy


@dataclass(frozen=True)
class Warehouse:
    id: int
    org_id: int
    code: str
    name: str


def _row(r: sqlite3.Row) -> Warehouse:
    return Warehouse(r["id"], r["org_id"], r["code"], r["name"])


def list_warehouses(conn: sqlite3.Connection, org_id: int) -> list[Warehouse]:
    return [_row(r) for r in legacy.Query(conn, "warehouses").filter_by(org_id=org_id).order_by("code").all()]


def get_warehouse_by_code(conn: sqlite3.Connection, org_id: int, code: str) -> Warehouse | None:
    r = legacy.Query(conn, "warehouses").filter_by(org_id=org_id, code=code).first()
    return _row(r) if r else None


def create_warehouse(conn: sqlite3.Connection, org_id: int, code: str, name: str) -> Warehouse:
    new_id = legacy.insert(conn, "warehouses", org_id=org_id, code=code, name=name)
    return Warehouse(new_id, org_id, code, name)
