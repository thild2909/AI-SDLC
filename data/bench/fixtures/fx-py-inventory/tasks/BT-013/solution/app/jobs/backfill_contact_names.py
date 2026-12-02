"""Backfill suppliers.contact_first_name / contact_last_name from contact_name.

Batched (one transaction per batch, sleep between batches) and resumable: progress (last processed id) is stored in
``job_progress`` in the same transaction as each batch, so a killed run resumes after the last committed batch and
no row is processed twice. Rows that already have a first name (written by the dual-writing app) are skipped.

    python -m app.jobs.backfill_contact_names [--db PATH] [--batch-size 10000] [--sleep 0.1]
"""
from __future__ import annotations

import argparse
import sqlite3
import time
from collections.abc import Sequence

from app.db import connect
from app.repositories.base import transaction
from app.repositories.suppliers import split_contact_name

JOB = "backfill_contact_names"


def _last_id(conn: sqlite3.Connection) -> int:
    conn.execute("CREATE TABLE IF NOT EXISTS job_progress (job TEXT PRIMARY KEY, last_id INTEGER NOT NULL)")
    row = conn.execute("SELECT last_id FROM job_progress WHERE job = ?", (JOB,)).fetchone()
    return int(row[0]) if row else 0


def run(conn: sqlite3.Connection, *, batch_size: int = 10_000, sleep_seconds: float = 0.1,
        max_batches: int | None = None) -> int:
    """Backfill up to ``max_batches`` batches (None = until done). Returns the number of rows updated."""
    last_id = _last_id(conn)
    updated = batches = 0
    while max_batches is None or batches < max_batches:
        rows = conn.execute("SELECT id, contact_name FROM suppliers WHERE id > ? ORDER BY id LIMIT ?",
                            (last_id, batch_size)).fetchall()
        if not rows:
            break
        with transaction(conn):
            cur = conn.executemany(
                "UPDATE suppliers SET contact_first_name = ?, contact_last_name = ? "
                "WHERE id = ? AND contact_first_name IS NULL",
                [(*split_contact_name(r["contact_name"]), r["id"]) for r in rows])
            updated += max(cur.rowcount, 0)
            last_id = rows[-1]["id"]
            conn.execute("INSERT INTO job_progress (job, last_id) VALUES (?, ?) "
                         "ON CONFLICT (job) DO UPDATE SET last_id = excluded.last_id", (JOB, last_id))
        batches += 1
        if sleep_seconds:
            time.sleep(sleep_seconds)
    return updated


def main(argv: Sequence[str] | None = None) -> int:
    from app.settings import get_settings

    p = argparse.ArgumentParser(prog="python -m app.jobs.backfill_contact_names")
    p.add_argument("--db", default=None)
    p.add_argument("--batch-size", type=int, default=10_000)
    p.add_argument("--sleep", type=float, default=0.1)
    ns = p.parse_args(argv)
    conn = connect(ns.db or get_settings().db_path)
    n = run(conn, batch_size=ns.batch_size, sleep_seconds=ns.sleep)
    left = conn.execute("SELECT count(*) FROM suppliers WHERE contact_first_name IS NULL").fetchone()[0]
    print(f"backfilled {n} rows; {left} rows without contact_first_name")
    return 0 if left == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
