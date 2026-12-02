"""Run the golden API requests against the repository at argv[1] and print one JSON document.

argv[2] = "baseline" (deprecation warnings ignored) | "candidate" (DeprecationWarning is an error).
Per request: status, body, and the set of (verb, table) SQL statements it issued (sqlite trace callback).
Also: final table contents and the signatures of every public function in app/repositories/*.py.
"""
from __future__ import annotations

import importlib
import inspect
import json
import pkgutil
import re
import sys
import warnings

repo, mode = sys.argv[1], sys.argv[2]
sys.path.insert(0, repo)
warnings.simplefilter("ignore" if mode == "baseline" else "error", DeprecationWarning)

import app.clock  # noqa: E402

app.clock.now_iso = lambda: "2026-01-01T00:00:00Z"  # type: ignore[assignment]

import app.repositories as repositories  # noqa: E402
from app.auth.scopes import issue_token  # noqa: E402
from app.db import connect  # noqa: E402
from app.main import create_app  # noqa: E402
from app.migrate import upgrade  # noqa: E402

_STMT = re.compile(r"^\s*(SELECT|INSERT|UPDATE|DELETE)\b.*?\b(?:FROM|INTO|UPDATE)\s+([A-Za-z_]+)", re.I | re.S)


def main() -> None:
    conn = connect(":memory:")
    upgrade(conn)
    t1 = issue_token(conn, user="g1", org_id=1, token="golden-1")
    t2 = issue_token(conn, user="g2", org_id=2, token="golden-2")
    api = create_app(conn)
    trace: list[str] = []
    conn.set_trace_callback(trace.append)
    reqs: list[tuple[str, str, str, object]] = [
        ("POST", "/warehouses", t1, {"code": "WH-1", "name": "Main"}),
        ("POST", "/warehouses", t1, {"code": "WH-2", "name": "Overflow"}),
        ("POST", "/warehouses", t1, {"code": "wh-1", "name": "Dup"}),
        ("GET", "/warehouses", t1, None),
        ("POST", "/suppliers", t1, {"name": "Acme", "contact_name": "Ana Maria Silva", "email": "a@acme.test"}),
        ("POST", "/suppliers", t1, {"name": "O'Brien & Sons", "contact_name": "Liam O'Brien"}),
        ("GET", "/suppliers", t1, None),
        ("GET", "/suppliers/1", t1, None),
        ("PATCH", "/suppliers/2", t1, {"email": "liam@obrien.test"}),
        ("GET", "/suppliers/99", t1, None),
        ("POST", "/items", t1, {"sku": "a-1", "name": "Anchor", "unit_cost": "1.25", "supplier_id": 1}),
        ("POST", "/items", t1, {"sku": "b'; DROP TABLE items;--", "name": "Robert'); --", "unit_cost": "0.5"}),
        ("POST", "/items", t1, {"sku": "A-1", "name": "dup", "unit_cost": "1"}),
        ("POST", "/items", t1, {"sku": "C-3", "name": "x", "unit_cost": "1", "supplier_id": 42}),
        ("GET", "/items", t1, None),
        ("GET", "/items?limit=1", t1, None),
        ("GET", "/items?limit=1&after=1", t1, None),
        ("GET", "/items/1", t1, None),
        ("PATCH", "/items/2", t1, {"name": "Bobby ' Tables", "unit_cost": "0.75"}),
        ("POST", "/items/1/movements", t1, {"warehouse": "WH-1", "kind": "receipt", "quantity": 40}),
        ("POST", "/items/1/movements", t1, {"warehouse": "WH-1", "kind": "sale", "quantity": -41}),
        ("POST", "/items/1/movements", t1, {"warehouse": "WH-1", "kind": "adjustment", "quantity": -3, "reason": "it's broken"}),
        ("POST", "/items/2/movements", t1, {"warehouse": "WH-2", "kind": "receipt", "quantity": 7}),
        ("GET", "/items/1/movements", t1, None),
        ("GET", "/items/1/stock", t1, None),
        ("GET", "/reports/valuation?warehouse=WH-1", t1, None),
        ("GET", "/items/1", t2, None),
    ]
    out: dict[str, object] = {"requests": []}
    for method, url, tok, body in reqs:
        trace.clear()
        r = api.request(method, url, token=tok, body=body)
        stmts = sorted({f"{m.group(1).upper()} {m.group(2).lower()}" for s in trace if (m := _STMT.match(s))})
        out["requests"].append({"req": f"{method} {url}", "status": r.status,  # type: ignore[attr-defined]
                                "body": r.content().decode(), "sql": stmts})
    conn.set_trace_callback(None)
    out["tables"] = {t: [list(row) for row in conn.execute(f"SELECT * FROM {t} ORDER BY 1")]
                     for t in ("warehouses", "suppliers", "items", "stock_levels", "stock_movements")}
    sigs: dict[str, str] = {}
    for info in pkgutil.iter_modules(repositories.__path__):
        mod = importlib.import_module(f"app.repositories.{info.name}")
        for name, fn in vars(mod).items():
            if inspect.isfunction(fn) and not name.startswith("_") and fn.__module__ == mod.__name__:
                sigs[f"{info.name}.{name}"] = str(inspect.signature(fn))
    out["signatures"] = sigs
    print(json.dumps(out, indent=1, sort_keys=True))


main()
