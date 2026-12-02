"""Suppliers."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass

from app.clock import now_iso
from app.repositories.base import fetch_all, get_by_id


@dataclass(frozen=True)
class Supplier:
    id: int
    org_id: int
    name: str
    contact_name: str
    email: str | None
    created_at: str


def _row(r: sqlite3.Row) -> Supplier:
    return Supplier(r["id"], r["org_id"], r["name"], r["contact_name"], r["email"], r["created_at"])


def list_suppliers(conn: sqlite3.Connection, org_id: int) -> list[Supplier]:
    return [_row(r) for r in fetch_all(conn, "SELECT * FROM suppliers WHERE org_id = ? ORDER BY id", (org_id,))]


def get_supplier(conn: sqlite3.Connection, org_id: int, supplier_id: int) -> Supplier | None:
    r = get_by_id(conn, "suppliers", supplier_id)
    return _row(r) if r and r["org_id"] == org_id else None


def create_supplier(conn: sqlite3.Connection, org_id: int, name: str, contact_name: str,
                    email: str | None = None) -> Supplier:
    cur = conn.execute("INSERT INTO suppliers (org_id, name, contact_name, email, created_at) VALUES (?, ?, ?, ?, ?)",
                       (org_id, name, contact_name, email, now_iso()))
    created = get_supplier(conn, org_id, int(cur.lastrowid or 0))
    assert created is not None
    return created


def update_supplier(conn: sqlite3.Connection, org_id: int, supplier_id: int, *, name: str | None = None,
                    contact_name: str | None = None, email: str | None = None) -> Supplier | None:
    current = get_supplier(conn, org_id, supplier_id)
    if current is None:
        return None
    conn.execute("UPDATE suppliers SET name = ?, contact_name = ?, email = ? WHERE id = ? AND org_id = ?",
                 (name if name is not None else current.name,
                  contact_name if contact_name is not None else current.contact_name,
                  email if email is not None else current.email, supplier_id, org_id))
    return get_supplier(conn, org_id, supplier_id)
