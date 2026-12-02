"""Legacy query helper (the pre-1.0 data layer). DEPRECATED.

It builds SQL *text* by interpolating quoted values (``quote``) instead of binding parameters, and every entry point
emits :class:`LegacyAPIWarning`. New code uses ``conn.execute(sql, params)`` with ``?`` placeholders.
"""
from __future__ import annotations

import sqlite3
import warnings
from decimal import Decimal
from typing import Any


class LegacyAPIWarning(DeprecationWarning):
    """Raised (as a warning) by every legacy query entry point."""


def _warn(what: str) -> None:
    warnings.warn(f"{what} is a legacy query API; use conn.execute() with ? placeholders", LegacyAPIWarning,
                  stacklevel=3)


def quote(value: object) -> str:
    """SQL literal for ``value`` (strings single-quoted with quotes doubled)."""
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "1" if value else "0"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, (str, Decimal)):
        return "'" + str(value).replace("'", "''") + "'"
    raise TypeError(f"cannot quote {type(value).__name__}")


class Query:
    """``Query(conn, "items").filter_by(org_id=1).order_by("id").limit(10).all()``"""

    def __init__(self, conn: sqlite3.Connection, table: str, columns: str = "*") -> None:
        _warn("Query()")
        self._conn, self._table, self._columns = conn, table, columns
        self._joins: list[str] = []
        self._where: list[str] = []
        self._order: list[str] = []
        self._limit: int | None = None

    def join(self, clause: str) -> Query:
        self._joins.append(clause)
        return self

    def filter_by(self, **values: Any) -> Query:
        self._where += [f"{k} = {quote(v)}" for k, v in values.items()]
        return self

    def filter(self, condition: str) -> Query:
        self._where.append(condition)
        return self

    def order_by(self, *columns: str) -> Query:
        self._order += columns
        return self

    def limit(self, n: int) -> Query:
        self._limit = n
        return self

    def sql(self) -> str:
        parts = [f"SELECT {self._columns} FROM {self._table}", *self._joins]
        if self._where:
            parts.append("WHERE " + " AND ".join(self._where))
        if self._order:
            parts.append("ORDER BY " + ", ".join(self._order))
        if self._limit is not None:
            parts.append(f"LIMIT {int(self._limit)}")
        return " ".join(parts)

    def all(self) -> list[sqlite3.Row]:
        return list(self._conn.execute(self.sql()).fetchall())

    def first(self) -> sqlite3.Row | None:
        row: sqlite3.Row | None = self._conn.execute(self.sql()).fetchone()
        return row


def get(conn: sqlite3.Connection, table: str, pk: int) -> sqlite3.Row | None:
    """Row by primary key (like the old ``Query.get``)."""
    _warn("legacy.get()")
    row: sqlite3.Row | None = conn.execute(f"SELECT * FROM {table} WHERE id = {quote(pk)}").fetchone()
    return row


def insert(conn: sqlite3.Connection, table: str, **values: Any) -> int:
    _warn("legacy.insert()")
    cols = ", ".join(values)
    cur = conn.execute(f"INSERT INTO {table} ({cols}) VALUES ({', '.join(quote(v) for v in values.values())})")
    return int(cur.lastrowid or 0)


def update(conn: sqlite3.Connection, table: str, where: dict[str, Any], **values: Any) -> int:
    _warn("legacy.update()")
    sets = ", ".join(f"{k} = {quote(v)}" for k, v in values.items())
    cond = " AND ".join(f"{k} = {quote(v)}" for k, v in where.items())
    return conn.execute(f"UPDATE {table} SET {sets} WHERE {cond}").rowcount


def raw(conn: sqlite3.Connection, template: str, **values: Any) -> sqlite3.Cursor:
    """``template`` with ``{name}`` placeholders replaced by quoted literals."""
    _warn("legacy.raw()")
    return conn.execute(template.format(**{k: quote(v) for k, v in values.items()}))
