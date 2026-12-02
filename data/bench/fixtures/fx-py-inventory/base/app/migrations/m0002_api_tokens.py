"""Bearer tokens (org, scopes, roles)."""
from __future__ import annotations

import sqlite3

revision = "0002"
down_revision: str | None = "0001"
manual = False


def up(conn: sqlite3.Connection) -> None:
    conn.execute("""CREATE TABLE api_tokens (
        token TEXT PRIMARY KEY,
        user TEXT NOT NULL,
        org_id INTEGER NOT NULL,
        scopes TEXT NOT NULL,
        roles TEXT NOT NULL DEFAULT '')""")


def down(conn: sqlite3.Connection) -> None:
    conn.execute("DROP TABLE api_tokens")
