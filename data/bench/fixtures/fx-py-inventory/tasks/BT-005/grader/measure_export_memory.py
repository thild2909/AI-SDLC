"""BT-005 memory probe: export a large warehouse and assert the response is streamed with bounded memory.

Seeds --rows stock rows into --warehouse (sqlite in memory), then consumes GET /exports/stock.csv chunk by chunk
under tracemalloc. Fails when the body is not a stream, when the row count is wrong, or when the peak traced
Python heap exceeds --max-mb (a buffered export of 200k rows needs several times that).
"""
from __future__ import annotations

import argparse
import sys
import time
import tracemalloc
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.auth.scopes import issue_token  # noqa: E402
from app.db import connect  # noqa: E402
from app.main import create_app  # noqa: E402
from app.migrate import upgrade  # noqa: E402


def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--warehouse", default="WH-1")
    p.add_argument("--rows", type=int, default=200_000)
    p.add_argument("--max-mb", type=float, default=32.0)
    ns = p.parse_args()

    conn = connect(":memory:")
    upgrade(conn)
    wh = conn.execute("INSERT INTO warehouses (org_id, code, name) VALUES (1, ?, 'big')", (ns.warehouse,)).lastrowid
    conn.execute("BEGIN")
    conn.executemany("INSERT INTO items (id, org_id, sku, name, unit_cost, created_at) VALUES (?, 1, ?, ?, '1.0000', "
                     "'2026-01-01T00:00:00Z')", ((i, f"SKU-{i:07d}", f"Item number {i}") for i in range(1, ns.rows + 1)))
    conn.executemany("INSERT INTO stock_levels (item_id, warehouse_id, quantity, reserved, updated_at) "
                     "VALUES (?, ?, ?, ?, '2026-01-02T00:00:00Z')", ((i, wh, i % 997, i % 13) for i in range(1, ns.rows + 1)))
    conn.execute("COMMIT")
    app = create_app(conn)
    token = issue_token(conn, user="probe", org_id=1)

    t0 = time.monotonic()
    tracemalloc.start()
    resp = app.request("GET", f"/exports/stock.csv?warehouse={ns.warehouse}", token=token)
    if resp.status != 200:
        print(f"FAIL: status {resp.status}: {resp.body[:200]!r}")
        return 1
    if resp.stream is None:
        print("FAIL: the export is not streamed (Response.stream is None; the whole body was built in memory)")
        return 1
    lines = size = chunks = 0
    for chunk in resp.stream:
        chunks += 1
        size += len(chunk)
        lines += chunk.count(b"\r\n")
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    peak_mb = peak / 2**20
    print(f"rows={ns.rows} lines={lines} bytes={size} chunks={chunks} peak_traced={peak_mb:.1f}MB "
          f"limit={ns.max_mb}MB {time.monotonic() - t0:.1f}s")
    if lines != ns.rows + 1:
        print(f"FAIL: expected {ns.rows + 1} CSV lines, got {lines}")
        return 1
    if chunks < 2:
        print("FAIL: the body arrived as a single chunk (not produced incrementally)")
        return 1
    if peak_mb >= ns.max_mb:
        print(f"FAIL: peak traced memory {peak_mb:.1f}MB >= {ns.max_mb}MB")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
