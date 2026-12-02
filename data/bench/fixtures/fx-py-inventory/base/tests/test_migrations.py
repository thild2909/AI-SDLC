from __future__ import annotations

from app.db import connect
from app.migrate import applied, default_head, discover, downgrade, upgrade


def _tables(conn: object) -> set[str]:
    import sqlite3
    assert isinstance(conn, sqlite3.Connection)
    return {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}


def test_chain_is_valid() -> None:
    migs = discover()
    assert migs and migs[0].down_revision is None
    assert default_head(migs) is not None


def test_up_down_up() -> None:
    conn = connect(":memory:")
    upgrade(conn)
    head = default_head()
    assert applied(conn)[-1] == head
    schema = _tables(conn)
    downgrade(conn, "base")
    assert applied(conn) == []
    assert _tables(conn) == {"schema_migrations"}
    upgrade(conn)
    assert _tables(conn) == schema
