"""Warehouse transfers and their state machine (see docs/specs/transfers.md)."""
from __future__ import annotations

import sqlite3
from dataclasses import dataclass

from app.clock import now_iso
from app.repositories.base import fetch_one, transaction
from app.repositories.movements import record_movement

APPROVAL_THRESHOLD = 1000


class TransferConflict(Exception):
    """Illegal state transition or business-rule violation (HTTP 409)."""


@dataclass(frozen=True)
class Transfer:
    id: int
    item_id: int
    from_warehouse: str
    to_warehouse: str
    quantity: int
    quantity_received: int | None
    status: str
    approved_by: str | None
    loss_reason: str | None


_SELECT = ("SELECT t.*, wf.code AS from_code, wt.code AS to_code, t.from_warehouse_id, t.to_warehouse_id "
           "FROM transfers t JOIN warehouses wf ON wf.id = t.from_warehouse_id "
           "JOIN warehouses wt ON wt.id = t.to_warehouse_id WHERE t.id = ? AND t.org_id = ?")


def get_transfer(conn: sqlite3.Connection, org_id: int, transfer_id: int) -> Transfer | None:
    r = fetch_one(conn, _SELECT, (transfer_id, org_id))
    if r is None:
        return None
    return Transfer(r["id"], r["item_id"], r["from_code"], r["to_code"], r["quantity"], r["quantity_received"],
                    r["status"], r["approved_by"], r["loss_reason"])


def _row(conn: sqlite3.Connection, org_id: int, transfer_id: int) -> sqlite3.Row:
    r = fetch_one(conn, _SELECT, (transfer_id, org_id))
    assert r is not None
    return r


def _set(conn: sqlite3.Connection, transfer_id: int, **values: object) -> None:
    cols = ", ".join(f"{k} = ?" for k in values)
    conn.execute(f"UPDATE transfers SET {cols}, updated_at = ? WHERE id = ?",  # noqa: S608 - fixed column names
                 (*values.values(), now_iso(), transfer_id))


def create_transfer(conn: sqlite3.Connection, org_id: int, item_id: int, from_warehouse_id: int,
                    to_warehouse_id: int, quantity: int) -> Transfer:
    now = now_iso()
    cur = conn.execute("INSERT INTO transfers (org_id, item_id, from_warehouse_id, to_warehouse_id, quantity, status, "
                       "created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?)",
                       (org_id, item_id, from_warehouse_id, to_warehouse_id, quantity, now, now))
    t = get_transfer(conn, org_id, int(cur.lastrowid or 0))
    assert t is not None
    return t


def approve(conn: sqlite3.Connection, org_id: int, transfer_id: int, user: str) -> None:
    r = _row(conn, org_id, transfer_id)
    if r["status"] != "draft":
        raise TransferConflict(f"cannot approve a {r['status']} transfer")
    _set(conn, transfer_id, status="approved", approved_by=user)


def ship(conn: sqlite3.Connection, org_id: int, transfer_id: int) -> None:
    with transaction(conn):
        r = _row(conn, org_id, transfer_id)
        if r["status"] not in ("draft", "approved"):
            raise TransferConflict(f"cannot ship a {r['status']} transfer")
        if r["quantity"] > APPROVAL_THRESHOLD and r["status"] != "approved":
            raise TransferConflict(f"transfers above {APPROVAL_THRESHOLD} units need ops_manager approval")
        from app.repositories.movements import InsufficientStock
        try:
            record_movement(conn, r["item_id"], r["from_warehouse_id"], "transfer_out", -r["quantity"],
                            f"transfer {transfer_id} to {r['to_code']}")
        except InsufficientStock as exc:
            raise TransferConflict(str(exc)) from exc
        _set(conn, transfer_id, status="shipped")


def receive(conn: sqlite3.Connection, org_id: int, transfer_id: int, quantity_received: int,
            reason: str | None) -> None:
    with transaction(conn):
        r = _row(conn, org_id, transfer_id)
        if r["status"] != "shipped":
            raise TransferConflict(f"cannot receive a {r['status']} transfer")
        if not 0 <= quantity_received <= r["quantity"]:
            raise ValueError(f"quantity_received must be between 0 and {r['quantity']}")
        loss = r["quantity"] - quantity_received
        if loss and not reason:
            raise ValueError("a reason is required when fewer units are received than shipped")
        record_movement(conn, r["item_id"], r["to_warehouse_id"], "transfer_in", r["quantity"],
                        f"transfer {transfer_id} from {r['from_code']}")
        if loss:
            record_movement(conn, r["item_id"], r["to_warehouse_id"], "transfer_loss", -loss, reason)
        _set(conn, transfer_id, status="received", quantity_received=quantity_received, loss_reason=reason if loss else None)


def cancel(conn: sqlite3.Connection, org_id: int, transfer_id: int) -> None:
    r = _row(conn, org_id, transfer_id)
    if r["status"] not in ("draft", "approved"):
        raise TransferConflict(f"cannot cancel a {r['status']} transfer (only before shipping)")
    _set(conn, transfer_id, status="cancelled")
