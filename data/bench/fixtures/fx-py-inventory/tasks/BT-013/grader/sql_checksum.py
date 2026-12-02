"""BT-013 SQL probe: the backfill must not add / remove / duplicate rows.

Fresh db -> `python -m app.migrate up` -> deterministic suppliers (contact_name only, as written before the
expand) -> checksum (count, md5 of ordered ids) -> `python -m app.jobs.backfill_contact_names` -> checksum again.
Passes when the checksums are equal and every row has contact_first_name.
"""
from __future__ import annotations

import argparse
import hashlib
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))

from dataset import seed_suppliers  # noqa: E402


def checksum(conn: sqlite3.Connection) -> tuple[int, str]:
    """SELECT count(*), md5(string_agg(id::text, ',' ORDER BY id)) FROM suppliers"""
    ids = [str(r[0]) for r in conn.execute("SELECT id FROM suppliers ORDER BY id")]
    return len(ids), hashlib.md5(",".join(ids).encode()).hexdigest()  # noqa: S324 - checksum, not security


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--rows", type=int, default=50_000)
    ns = p.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        db = str(Path(tmp) / "inventory.db")
        r = subprocess.run([sys.executable, "-m", "app.migrate", "up", "--db", db], cwd=ROOT, capture_output=True,
                           text=True)
        print(r.stdout.strip(), r.stderr.strip())
        if r.returncode:
            return 1
        conn = sqlite3.connect(db, isolation_level=None)
        seed_suppliers(conn, ns.rows)
        before = checksum(conn)
        conn.close()
        r = subprocess.run([sys.executable, "-m", "app.jobs.backfill_contact_names", "--db", db, "--batch-size", "5000",
                            "--sleep", "0"], cwd=ROOT, capture_output=True, text=True, timeout=120)
        print(r.stdout.strip(), r.stderr.strip()[-1500:])
        if r.returncode:
            print("FAIL: backfill job failed")
            return 1
        conn = sqlite3.connect(db)
        after = checksum(conn)
        missing = conn.execute("SELECT count(*) FROM suppliers WHERE contact_first_name IS NULL").fetchone()[0]
        conn.close()
    print(f"before={before} after={after} missing_first_name={missing}")
    if before != after:
        print("FAIL: checksum changed")
        return 1
    if missing:
        print("FAIL: rows left without contact_first_name")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
