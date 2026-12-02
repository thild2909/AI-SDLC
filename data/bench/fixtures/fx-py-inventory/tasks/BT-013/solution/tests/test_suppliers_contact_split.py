from __future__ import annotations

import sqlite3

import pytest

from app.jobs.backfill_contact_names import run
from app.main import App
from app.migrate import default_head, discover, downgrade, upgrade
from app.repositories.suppliers import split_contact_name


@pytest.mark.parametrize(("raw", "expected"), [
    ("Ana Maria Silva", ("Ana Maria", "Silva")),
    ("Cher", ("Cher", "")),
    ("  Bob   Lee  ", ("Bob", "Lee")),
])
def test_split_contact_name(raw: str, expected: tuple[str, str]) -> None:
    assert split_contact_name(raw) == expected


def test_dual_write(app: App, token: str, conn: sqlite3.Connection) -> None:
    sid = app.request("POST", "/suppliers", token=token, body={"name": "A", "contact_name": "Ana Maria Silva"}).json()["id"]
    app.request("PATCH", f"/suppliers/{sid}", token=token, body={"contact_name": "Bob Lee"})
    row = conn.execute("SELECT contact_first_name, contact_last_name FROM suppliers WHERE id = ?", (sid,)).fetchone()
    assert tuple(row) == ("Bob", "Lee")


def test_backfill_resumes_and_contract_is_manual(conn: sqlite3.Connection) -> None:
    conn.executemany("INSERT INTO suppliers (org_id, name, contact_name, created_at) VALUES (1, 's', ?, 'now')",
                     [(f"First{i} Last{i}",) for i in range(25)])
    assert run(conn, batch_size=10, sleep_seconds=0, max_batches=1) == 10
    assert run(conn, batch_size=10, sleep_seconds=0) == 15
    assert run(conn, batch_size=10, sleep_seconds=0) == 0
    contract = [m for m in discover() if m.manual]
    assert len(contract) == 1 and contract[0].down_revision == default_head()
    upgrade(conn, contract[0].revision)
    cols = {r[1] for r in conn.execute("PRAGMA table_info(suppliers)")}
    assert "contact_name" not in cols
    downgrade(conn, default_head())
    assert conn.execute("SELECT contact_name FROM suppliers WHERE id = 1").fetchone()[0] == "First0 Last0"
