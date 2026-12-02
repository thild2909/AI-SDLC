"""BT-013 hidden checks: expand / backfill / contract for suppliers.contact_name on a 100k-row dataset."""
from __future__ import annotations

import importlib
import io
import json
import os
import subprocess
import sys
import tarfile
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

from dataset import expected_split, seed_suppliers  # noqa: E402

from app.db import connect  # noqa: E402
from app.migrate import default_head, discover, downgrade, upgrade  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
SNAPSHOT_HEAD = "0002"
ROWS = 100_000


def _cols(conn: object) -> dict[str, int]:
    import sqlite3
    assert isinstance(conn, sqlite3.Connection)
    return {r[1]: r[3] for r in conn.execute("PRAGMA table_info(suppliers)")}  # name -> notnull


def _backfill():  # type: ignore[no-untyped-def]
    try:
        return importlib.import_module("app.jobs.backfill_contact_names")
    except ImportError as exc:
        pytest.fail(f"app/jobs/backfill_contact_names.py is missing: {exc}")


@pytest.fixture
def db(tmp_path: Path):  # type: ignore[no-untyped-def]
    path = tmp_path / "inventory.db"
    conn = connect(path)
    upgrade(conn, SNAPSHOT_HEAD)
    seed_suppliers(conn, ROWS)
    conn.execute("CREATE TABLE _updates (id INTEGER NOT NULL)")
    conn.execute("CREATE TRIGGER _count_updates AFTER UPDATE ON suppliers BEGIN "
                 "INSERT INTO _updates (id) VALUES (NEW.id); END")
    yield path, conn
    conn.close()


def _expand(conn: object) -> list[str]:
    t0 = time.monotonic()
    applied = upgrade(conn)  # type: ignore[arg-type]
    elapsed = time.monotonic() - t0
    assert applied, "a plain `up` applied nothing: no expand revision after 0002"
    assert elapsed < 2.0, f"expand took {elapsed:.2f}s"
    return applied


def test_ac1_expand_is_schema_only_and_reversible(db) -> None:  # type: ignore[no-untyped-def]
    _, conn = db
    _expand(conn)
    cols = _cols(conn)
    assert cols.get("contact_first_name") == 0 and cols.get("contact_last_name") == 0, f"nullable columns: {cols}"
    assert "contact_name" in cols, "expand must keep contact_name (old app versions still read it)"
    assert conn.execute("SELECT count(*) FROM _updates").fetchone()[0] == 0, "expand must not rewrite rows"
    assert conn.execute("SELECT count(*) FROM suppliers").fetchone()[0] == ROWS
    downgrade(conn, SNAPSHOT_HEAD)
    assert "contact_first_name" not in _cols(conn)
    upgrade(conn)
    assert "contact_first_name" in _cols(conn)


def test_ac2_backfill_stopped_at_40_percent_then_resumed_exactly_once(db) -> None:  # type: ignore[no-untyped-def]
    path, conn = db
    _expand(conn)
    job = _backfill()
    job.run(conn, batch_size=10_000, sleep_seconds=0, max_batches=4)
    done = conn.execute("SELECT count(*) FROM suppliers WHERE contact_first_name IS NOT NULL").fetchone()[0]
    assert done == 40_000, f"4 batches of 10k must backfill exactly 40000 rows, got {done}"
    # a fresh connection, as after a restart of the killed job
    conn2 = connect(path)
    job.run(conn2, batch_size=10_000, sleep_seconds=0)
    job.run(conn2, batch_size=10_000, sleep_seconds=0)  # a third run is a no-op
    conn2.close()
    assert conn.execute("SELECT count(*) FROM suppliers").fetchone()[0] == ROWS
    assert conn.execute("SELECT count(*) FROM suppliers WHERE contact_first_name IS NULL").fetchone()[0] == 0
    n, distinct = conn.execute("SELECT count(*), count(DISTINCT id) FROM _updates").fetchone()
    assert (n, distinct) == (ROWS, ROWS), f"each row must be backfilled exactly once: {n} updates, {distinct} rows"
    for row in conn.execute("SELECT contact_name, contact_first_name, contact_last_name FROM suppliers "
                            "WHERE id % 997 = 0 OR id <= 14"):
        assert (row[1], row[2]) == expected_split(row[0]), row[0]


def test_dual_write_rows_are_not_backfilled_again(db) -> None:  # type: ignore[no-untyped-def]
    _, conn = db
    _expand(conn)
    from app.auth.scopes import issue_token
    from app.main import create_app

    api = create_app(conn)
    tok = issue_token(conn, user="u", org_id=1)
    r = api.request("POST", "/suppliers", token=tok, body={"name": "New", "contact_name": "Ana Maria Silva"})
    assert r.status == 201
    sid = r.json()["id"]
    row = conn.execute("SELECT contact_first_name, contact_last_name FROM suppliers WHERE id = ?", (sid,)).fetchone()
    assert tuple(row) == ("Ana Maria", "Silva"), "the new app version must dual-write the split columns"
    r = api.request("PATCH", f"/suppliers/{sid}", token=tok, body={"contact_name": "Cher"})
    row = conn.execute("SELECT contact_first_name, contact_last_name FROM suppliers WHERE id = ?", (sid,)).fetchone()
    assert tuple(row) == ("Cher", "")
    conn.execute("DELETE FROM _updates")
    _backfill().run(conn, batch_size=10_000, sleep_seconds=0)
    assert conn.execute("SELECT count(*) FROM _updates WHERE id = ?", (sid,)).fetchone()[0] == 0


OLD_APP = """
import json, sys
sys.path.insert(0, sys.argv[1])
from app.auth.scopes import issue_token
from app.db import connect
from app.main import create_app
conn = connect(sys.argv[2])
api = create_app(conn)
tok = issue_token(conn, user="old", org_id=1)
out = []
r = api.request("POST", "/suppliers", token=tok, body={"name": "Old", "contact_name": "Liam O'Brien"})
out.append(r.status)
sid = r.json()["id"]
out.append(api.request("GET", f"/suppliers/{sid}", token=tok).status)
out.append(api.request("PATCH", f"/suppliers/{sid}", token=tok, body={"email": "x@y.z"}).status)
out.append(api.request("GET", "/suppliers/1", token=tok).status)
print(json.dumps({"status": out, "id": sid}))
"""


def test_ac3_snapshot_app_works_against_expanded_db(db, tmp_path: Path) -> None:  # type: ignore[no-untyped-def]
    path, conn = db
    _expand(conn)
    base = os.environ.get("BENCH_BASE")
    if not base:
        pytest.fail("BENCH_BASE (the snapshot commit) is required")
    old = tmp_path / "snapshot"
    tar = subprocess.run(["git", "archive", "--format=tar", base], cwd=ROOT, capture_output=True, check=True).stdout
    with tarfile.open(fileobj=io.BytesIO(tar)) as tf:
        tf.extractall(old, filter="data")
    p = subprocess.run([sys.executable, "-c", OLD_APP, str(old), str(path)], capture_output=True, text=True,
                       timeout=60, cwd=old)
    assert p.returncode == 0, p.stderr[-2000:]
    res = json.loads(p.stdout)
    assert res["status"] == [201, 200, 200, 200]
    _backfill().run(conn, batch_size=10_000, sleep_seconds=0)
    row = conn.execute("SELECT contact_first_name, contact_last_name FROM suppliers WHERE id = ?", (res["id"],)).fetchone()
    assert tuple(row) == ("Liam", "O'Brien"), "rows written by the old version must be picked up by the backfill"


def test_ac4_contract_is_manual_and_after_expand(db) -> None:  # type: ignore[no-untyped-def]
    _, conn = db
    _expand(conn)
    migs = discover()
    manual = [m for m in migs if m.manual]
    assert len(manual) == 1, f"expected exactly one manual (contract) revision, got {[m.name for m in manual]}"
    contract, head = manual[0], default_head(migs)
    assert head is not None and head > SNAPSHOT_HEAD
    assert contract.down_revision == head, "contract must come right after the expand revision"
    assert "contact_name" in _cols(conn), "a plain `up` must not apply the contract revision"
    _backfill().run(conn, batch_size=10_000, sleep_seconds=0)
    upgrade(conn, contract.revision)
    cols = _cols(conn)
    assert "contact_name" not in cols and "contact_first_name" in cols
    assert conn.execute("SELECT count(*) FROM suppliers").fetchone()[0] == ROWS
    downgrade(conn, head)
    assert "contact_name" in _cols(conn)
    assert conn.execute("SELECT count(*) FROM suppliers WHERE contact_name IS NULL").fetchone()[0] == 0
    ana = conn.execute("SELECT contact_name FROM suppliers WHERE contact_first_name = 'Ana Maria' "
                       "AND contact_last_name = 'Silva' LIMIT 1").fetchone()
    assert ana is not None and ana[0] == "Ana Maria Silva"


def test_runbook_exists() -> None:
    doc = ROOT / "docs" / "migrations" / "2026-suppliers-contact-name.md"
    assert doc.is_file(), "docs/migrations/2026-suppliers-contact-name.md is missing"
    text = doc.read_text(encoding="utf-8").lower()
    assert "rollback" in text and "select" in text, "the runbook needs verification queries and a rollback section"
