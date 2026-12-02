"""Bearer-token authentication: tokens live in ``api_tokens`` and carry an org, scopes and roles."""
from __future__ import annotations

import secrets
import sqlite3
from collections.abc import Iterable
from dataclasses import dataclass

INVENTORY_READ = "inventory:read"
INVENTORY_WRITE = "inventory:write"
REPORTS_READ = "reports:read"
ALL_SCOPES = (INVENTORY_READ, INVENTORY_WRITE, REPORTS_READ)

#: roles (orthogonal to scopes): ``ops_manager`` approves sensitive operations
OPS_MANAGER = "ops_manager"


@dataclass(frozen=True)
class Principal:
    user: str
    org_id: int
    scopes: frozenset[str]
    roles: frozenset[str] = frozenset()


def issue_token(conn: sqlite3.Connection, *, user: str, org_id: int, scopes: Iterable[str] = ALL_SCOPES,
                roles: Iterable[str] = (), token: str | None = None) -> str:
    value = token or "tok_" + secrets.token_hex(16)
    conn.execute("INSERT INTO api_tokens (token, user, org_id, scopes, roles) VALUES (?, ?, ?, ?, ?)",
                 (value, user, org_id, " ".join(sorted(set(scopes))), " ".join(sorted(set(roles)))))
    return value


def authenticate(conn: sqlite3.Connection, authorization: str | None) -> Principal | None:
    if not authorization or not authorization.startswith("Bearer "):
        return None
    row = conn.execute("SELECT user, org_id, scopes, roles FROM api_tokens WHERE token = ?",
                       (authorization.removeprefix("Bearer ").strip(),)).fetchone()
    if row is None:
        return None
    return Principal(row["user"], row["org_id"], frozenset(row["scopes"].split()), frozenset(row["roles"].split()))
