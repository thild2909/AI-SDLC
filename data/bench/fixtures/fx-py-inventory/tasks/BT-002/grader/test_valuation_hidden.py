"""BT-002 hidden checks: exact Decimal valuation, rounded once (ROUND_HALF_EVEN), money as 2-decimal strings."""
from __future__ import annotations

import io
import random
import re
import sqlite3
import tokenize
from pathlib import Path
from typing import Any

import pytest

from app.auth.scopes import issue_token
from app.db import connect
from app.main import App, create_app
from app.migrate import upgrade

ROOT = Path(__file__).resolve().parents[1]
MONEY = re.compile(r"^-?\d+\.\d{2}$")
#: total of the deterministic WH-7 dataset below (sum of exact line values, rounded once, half-even)
EXPECTED_WH7_TOTAL = "181299.68"


def _seed_wh7(conn: sqlite3.Connection, org_id: int, lines: int, seed: int) -> None:
    rng = random.Random(seed)
    now = "2026-01-01T00:00:00Z"
    wh = conn.execute("INSERT INTO warehouses (org_id, code, name) VALUES (?, 'WH-7', 'Seven')", (org_id,)).lastrowid
    conn.execute("BEGIN")
    for n in range(lines):
        c = rng.randint(1, 25_500)  # unit cost in 1/10000
        cost = f"{c // 10000}.{c % 10000:04d}"
        item = conn.execute("INSERT INTO items (org_id, sku, name, unit_cost, created_at) VALUES (?, ?, ?, ?, ?)",
                            (org_id, f"V-{n:05d}", f"Valued {n}", cost, now)).lastrowid
        conn.execute("INSERT INTO stock_levels (item_id, warehouse_id, quantity, reserved, updated_at) "
                     "VALUES (?, ?, ?, 0, ?)", (item, wh, rng.randint(1, 119), now))
    conn.execute("COMMIT")


@pytest.fixture(scope="module")
def env() -> tuple[App, str]:
    conn = connect(":memory:")
    upgrade(conn)
    _seed_wh7(conn, 1, 2417, 7)
    _seed_wh7(conn, 2, 50, 8)  # another org's WH-7 must not leak into org 1's report
    return create_app(conn), issue_token(conn, user="finance", org_id=1)


def _get(env: tuple[App, str], url: str) -> Any:
    app, token = env
    r = app.request("GET", url, token=token)
    assert r.status == 200, r.content()
    return r.json()


def test_ac1_wh7_total_matches_finance(env: tuple[App, str]) -> None:
    body = _get(env, "/reports/valuation?warehouse=WH-7")
    assert len(body["lines"]) == 2417
    assert body["total"] == EXPECTED_WH7_TOTAL


def test_ac3_money_fields_are_two_decimal_strings(env: tuple[App, str]) -> None:
    body = _get(env, "/reports/valuation?warehouse=WH-7")
    assert isinstance(body["total"], str) and MONEY.match(body["total"])
    for line in body["lines"]:
        assert isinstance(line["value"], str) and MONEY.match(line["value"]), line


def test_total_rounded_once_half_even() -> None:
    conn = connect(":memory:")
    upgrade(conn)
    app, token = create_app(conn), issue_token(conn, user="f", org_id=1)
    now = "2026-01-01T00:00:00Z"
    for code, costs in (("H-ODD", ["0.0050", "0.0100"]), ("H-EVEN", ["0.0250"]), ("H-SUM", ["0.0040"] * 3)):
        wh = conn.execute("INSERT INTO warehouses (org_id, code, name) VALUES (1, ?, ?)", (code, code)).lastrowid
        for i, cost in enumerate(costs):
            item = conn.execute("INSERT INTO items (org_id, sku, name, unit_cost, created_at) VALUES (1, ?, 'x', ?, ?)",
                                (f"{code}-{i}", cost, now)).lastrowid
            conn.execute("INSERT INTO stock_levels (item_id, warehouse_id, quantity, reserved, updated_at) "
                         "VALUES (?, ?, 1, 0, ?)", (item, wh, now))
    totals = {code: app.request("GET", f"/reports/valuation?warehouse={code}", token=token).json()["total"]
              for code in ("H-ODD", "H-EVEN", "H-SUM")}
    # 0.015 -> 0.02 and 0.025 -> 0.02 (half-even); 3 x 0.004 = 0.012 -> 0.01 (rounding per line would give 0.00)
    assert totals == {"H-ODD": "0.02", "H-EVEN": "0.02", "H-SUM": "0.01"}


def test_ac2_no_float_in_valuation_service() -> None:
    src = (ROOT / "app" / "services" / "valuation.py").read_text(encoding="utf-8")
    names = [t.string for t in tokenize.generate_tokens(io.StringIO(src).readline) if t.type == tokenize.NAME]
    assert "float" not in names, "app/services/valuation.py must not use float in the money path"
