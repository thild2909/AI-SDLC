"""Suppliers."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass

from app.clock import now_iso
from app.db import legacy
from app.repositories.base import get_scoped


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
    return [_row(r) for r in legacy.Query(conn, "suppliers").filter_by(org_id=org_id).order_by("id").all()]


def get_supplier(conn: sqlite3.Connection, org_id: int, supplier_id: int) -> Supplier | None:
    r = get_scoped(conn, "suppliers", supplier_id, org_id)
    return _row(r) if r else None


def create_supplier(conn: sqlite3.Connection, org_id: int, name: str, contact_name: str,
                    email: str | None = None) -> Supplier:
    new_id = legacy.insert(conn, "suppliers", org_id=org_id, name=name, contact_name=contact_name, email=email,
                           created_at=now_iso())
    created = get_supplier(conn, org_id, new_id)
    assert created is not None
    return created


def update_supplier(conn: sqlite3.Connection, org_id: int, supplier_id: int, *, name: str | None = None,
                    contact_name: str | None = None, email: str | None = None) -> Supplier | None:
    current = get_supplier(conn, org_id, supplier_id)
    if current is None:
        return None
    legacy.update(conn, "suppliers", {"id": supplier_id, "org_id": org_id},
                  name=name if name is not None else current.name,
                  contact_name=contact_name if contact_name is not None else current.contact_name,
                  email=email if email is not None else current.email)
    return get_supplier(conn, org_id, supplier_id)
