"""PostgreSQL access with tenant isolation (RLS).

Every tenant-scoped statement runs inside `tenant_tx(tenant_id)`, which sets `app.tenant_id` and switches to the
non-superuser role `aeip_app` (defined in db/postgres/migrations/0000) so Row Level Security applies.
"""
from __future__ import annotations

import os
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from psycopg import Connection
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from .settings import get_settings

APP_ROLE = "aeip_app"
_pool: ConnectionPool | None = None


def pool() -> ConnectionPool:
    global _pool
    if _pool is None:
        url = get_settings().database_url
        _pool = ConnectionPool(url, min_size=1, max_size=10, kwargs={"row_factory": dict_row, **connect_kwargs(url)},
                               timeout=float(os.environ.get("MSN_DB_POOL_TIMEOUT_S", "10")), open=True)
    return _pool


def connect_kwargs(url: str) -> dict[str, Any]:
    """Fail-fast connection options. Without them a connect to an unresponsive server (paused container, dead host
    behind a port proxy that accepts TCP) blocks forever and every request / task waiting on the pool hangs.
    Values already in the URL win."""
    out: dict[str, Any] = {}
    if "connect_timeout" not in url:
        out["connect_timeout"] = int(os.environ.get("MSN_DB_CONNECT_TIMEOUT_S", "5"))
    if "keepalives" not in url:  # detect a peer that died after the connection was established
        out.update(keepalives=1, keepalives_idle=30, keepalives_interval=10, keepalives_count=3)
    return out


@contextmanager
def tenant_tx(tenant_id: str, conn_pool: ConnectionPool | None = None) -> Iterator[Connection]:
    if not tenant_id:
        raise ValueError("tenant_id is required for tenant-scoped access")
    p = conn_pool or pool()
    with p.connection() as conn, conn.transaction():
        conn.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant_id,))
        conn.execute(f"SET LOCAL ROLE {APP_ROLE}")
        yield conn


@contextmanager
def system_tx(conn_pool: ConnectionPool | None = None) -> Iterator[Connection]:
    """Cross-tenant system access (migrations, schedulers). Never use from request handlers."""
    p = conn_pool or pool()
    with p.connection() as conn, conn.transaction():
        yield conn
