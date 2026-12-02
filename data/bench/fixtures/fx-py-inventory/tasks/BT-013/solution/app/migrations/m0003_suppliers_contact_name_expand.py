"""Expand: suppliers.contact_first_name / contact_last_name (nullable; filled by dual-write + the backfill job).

sqlite ``ALTER TABLE ... ADD COLUMN`` only edits the schema (no table rewrite), so this is instant on any size.
"""
from __future__ import annotations

import sqlite3

revision = "0003"
down_revision: str | None = "0002"
manual = False


def up(conn: sqlite3.Connection) -> None:
    conn.execute("ALTER TABLE suppliers ADD COLUMN contact_first_name TEXT")
    conn.execute("ALTER TABLE suppliers ADD COLUMN contact_last_name TEXT")


def down(conn: sqlite3.Connection) -> None:
    conn.execute("ALTER TABLE suppliers DROP COLUMN contact_last_name")
    conn.execute("ALTER TABLE suppliers DROP COLUMN contact_first_name")
