"""Shared repository helpers: transactions and org scoping.

Every org-owned table has an ``org_id`` column. Rows are only ever loaded *within the caller's org*
(:func:`get_scoped`): a row of another org is indistinguishable from a missing row.
"""
from __future__ import annotations

import sqlite3
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

#: tables that carry ``org_id`` (the only tables get_scoped may read)
SCOPED_TABLES = frozenset({"warehouses", "suppliers", "items"})


@contextmanager
def transaction(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    """BEGIN / COMMIT (ROLLBACK on error); nested use joins the outer transaction."""
    if conn.in_transaction:
        yield conn
        return
    conn.execute("BEGIN")
    try:
        yield conn
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    conn.execute("COMMIT")


def get_scoped(conn: sqlite3.Connection, table: str, row_id: int, org_id: int) -> sqlite3.Row | None:
    """The row ``table.id == row_id`` if it belongs to ``org_id``; otherwise None."""
    if table not in SCOPED_TABLES:
        raise ValueError(f"{table} is not an org-scoped table")
    row: sqlite3.Row | None = conn.execute(f"SELECT * FROM {table} WHERE id = ? AND org_id = ?",  # noqa: S608
                                           (row_id, org_id)).fetchone()
    return row


def fetch_all(conn: sqlite3.Connection, sql: str, params: tuple[Any, ...] = ()) -> list[sqlite3.Row]:
    return list(conn.execute(sql, params).fetchall())


def fetch_one(conn: sqlite3.Connection, sql: str, params: tuple[Any, ...] = ()) -> sqlite3.Row | None:
    row: sqlite3.Row | None = conn.execute(sql, params).fetchone()
    return row
