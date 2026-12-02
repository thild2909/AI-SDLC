"""Contract: drop suppliers.contact_name. MANUAL - apply only after the backfill is verified and no running app
version reads contact_name any more: ``python -m app.migrate up --to 0004``."""
from __future__ import annotations

import sqlite3

revision = "0004"
down_revision: str | None = "0003"
manual = True


def up(conn: sqlite3.Connection) -> None:
    missing = conn.execute("SELECT count(*) FROM suppliers WHERE contact_first_name IS NULL").fetchone()[0]
    if missing:
        raise RuntimeError(f"{missing} suppliers are not backfilled; run python -m app.jobs.backfill_contact_names")
    conn.execute("ALTER TABLE suppliers DROP COLUMN contact_name")


def down(conn: sqlite3.Connection) -> None:
    conn.execute("ALTER TABLE suppliers ADD COLUMN contact_name TEXT")
    conn.execute("UPDATE suppliers SET contact_name = trim(contact_first_name || ' ' || coalesce(contact_last_name, ''))")
