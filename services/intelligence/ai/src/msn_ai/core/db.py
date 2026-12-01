"""PostgreSQL access with tenant isolation (RLS).

Every tenant-scoped statement runs inside `tenant_tx(tenant_id)`, which sets `app.tenant_id` and switches to the
non-superuser role `aeip_app` (defined in db/postgres/migrations/0000) so Row Level Security applies.
"""
from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager

from psycopg import Connection
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from .settings import get_settings

APP_ROLE = "aeip_app"
_pool: ConnectionPool | None = None


def pool() -> ConnectionPool:
    global _pool
    if _pool is None:
        _pool = ConnectionPool(get_settings().database_url, min_size=1, max_size=10, kwargs={"row_factory": dict_row}, open=True)
    return _pool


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
