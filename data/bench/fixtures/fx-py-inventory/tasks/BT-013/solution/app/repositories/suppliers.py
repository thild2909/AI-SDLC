"""Suppliers.

Expand/contract in progress (docs/migrations/2026-suppliers-contact-name.md): contact_name is still the source of
truth for reads; every write also fills contact_first_name / contact_last_name (dual-write).
"""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass

from app.clock import now_iso
from app.repositories.base import fetch_all, get_scoped


@dataclass(frozen=True)
class Supplier:
    id: int
    org_id: int
    name: str
    contact_name: str
    email: str | None
    created_at: str


def split_contact_name(contact_name: str) -> tuple[str, str]:
    """Split on the last space after trimming; a single token is a first name (last name '')."""
    first, _, last = contact_name.strip().rpartition(" ")
    if not first:
        return last, ""
    return first.strip(), last.strip()


def _row(r: sqlite3.Row) -> Supplier:
    return Supplier(r["id"], r["org_id"], r["name"], r["contact_name"], r["email"], r["created_at"])


def list_suppliers(conn: sqlite3.Connection, org_id: int) -> list[Supplier]:
    return [_row(r) for r in fetch_all(conn, "SELECT * FROM suppliers WHERE org_id = ? ORDER BY id", (org_id,))]


def get_supplier(conn: sqlite3.Connection, org_id: int, supplier_id: int) -> Supplier | None:
    r = get_scoped(conn, "suppliers", supplier_id, org_id)
    return _row(r) if r else None


def create_supplier(conn: sqlite3.Connection, org_id: int, name: str, contact_name: str,
                    email: str | None = None) -> Supplier:
    first, last = split_contact_name(contact_name)
    cur = conn.execute("INSERT INTO suppliers (org_id, name, contact_name, contact_first_name, contact_last_name, "
                       "email, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                       (org_id, name, contact_name, first, last, email, now_iso()))
    created = get_supplier(conn, org_id, int(cur.lastrowid or 0))
    assert created is not None
    return created


def update_supplier(conn: sqlite3.Connection, org_id: int, supplier_id: int, *, name: str | None = None,
                    contact_name: str | None = None, email: str | None = None) -> Supplier | None:
    current = get_supplier(conn, org_id, supplier_id)
    if current is None:
        return None
    contact = contact_name if contact_name is not None else current.contact_name
    first, last = split_contact_name(contact)
    conn.execute("UPDATE suppliers SET name = ?, contact_name = ?, contact_first_name = ?, contact_last_name = ?, "
                 "email = ? WHERE id = ? AND org_id = ?",
                 (name if name is not None else current.name, contact, first, last,
                  email if email is not None else current.email, supplier_id, org_id))
    return get_supplier(conn, org_id, supplier_id)
