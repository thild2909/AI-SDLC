"""sqlite3 connection handling.

Connections run in autocommit mode (``isolation_level=None``); multi-statement writes use
:func:`app.repositories.base.transaction`. Money (``items.unit_cost``) is stored as an exact decimal TEXT string with
4 decimals (sqlite has no exact NUMERIC type) and must be read with ``decimal.Decimal``.
"""
from __future__ import annotations

import sqlite3
from pathlib import Path


def connect(path: str | Path = ":memory:") -> sqlite3.Connection:
    if str(path) != ":memory:":
        Path(path).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn
