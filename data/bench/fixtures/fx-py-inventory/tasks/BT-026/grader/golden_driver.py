"""Golden API suite: run 60 requests (+ settings loading) against the repository at argv[1]; print JSON.

argv[2] = "baseline" (DeprecationWarning ignored) | "candidate" (DeprecationWarning is an error, also at import).
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import warnings

repo, mode = sys.argv[1], sys.argv[2]
sys.path.insert(0, repo)
warnings.simplefilter("ignore" if mode == "baseline" else "error", DeprecationWarning)

import app.clock  # noqa: E402

app.clock.now_iso = lambda: "2026-01-01T00:00:00Z"  # type: ignore[assignment]

from app.auth.scopes import INVENTORY_READ, issue_token  # noqa: E402
from app.db import connect  # noqa: E402
from app.main import create_app  # noqa: E402
from app.migrate import upgrade  # noqa: E402


def requests(t1: str, t2: str, ro: str) -> list[tuple[str, str, str | None, object]]:
    r: list[tuple[str, str, str | None, object]] = [
        ("GET", "/healthz", None, None),
        ("GET", "/items", None, None),
        ("POST", "/warehouses", t1, {"code": "wh-1", "name": "Main"}),
        ("POST", "/warehouses", t1, {"code": "WH-2", "name": "  Overflow  "}),
        ("POST", "/warehouses", t1, {"code": "", "name": "x"}),
        ("POST", "/warehouses", t1, {"code": "WH-1", "name": "dup"}),
        ("POST", "/warehouses", t1, {"code": "WH-3"}),
        ("POST", "/warehouses", ro, {"code": "WH-4", "name": "ro"}),
        ("GET", "/warehouses", t1, None),
        ("POST", "/suppliers", t1, {"name": "Acme", "contact_name": " Ana Maria Silva ", "email": "a@acme.test"}),
        ("POST", "/suppliers", t1, {"name": "Solo", "contact_name": "Cher"}),
        ("POST", "/suppliers", t1, {"name": "Bad", "contact_name": ""}),
        ("POST", "/suppliers", t1, {"name": "Bad", "contact_name": "X", "phone": "1"}),
        ("POST", "/suppliers", t1, {"name": 5, "contact_name": "X"}),
        ("GET", "/suppliers", t1, None),
        ("GET", "/suppliers/1", t1, None),
        ("PATCH", "/suppliers/2", t1, {"email": "cher@example.test"}),
        ("PATCH", "/suppliers/2", t1, {"bogus": True}),
        ("GET", "/suppliers/99", t1, None),
        ("GET", "/suppliers/1", t2, None),
        ("POST", "/items", t1, {"sku": "a-1", "name": "Anchor", "unit_cost": "1.25", "supplier_id": 1}),
        ("POST", "/items", t1, {"sku": " b-2 ", "name": " Bolt ", "unit_cost": 0.5}),
        ("POST", "/items", t1, {"sku": "c-3", "name": "Cog", "unit_cost": 3}),
        ("POST", "/items", t1, {"sku": "A-1", "name": "dup", "unit_cost": "1"}),
        ("POST", "/items", t1, {"sku": "d-4", "name": "x", "unit_cost": "-1"}),
        ("POST", "/items", t1, {"sku": "d-4", "name": "x", "unit_cost": "1.23456"}),
        ("POST", "/items", t1, {"sku": "d-4", "name": "x", "unit_cost": "abc"}),
        ("POST", "/items", t1, {"sku": "d-4", "name": "x", "unit_cost": True}),
        ("POST", "/items", t1, {"sku": "d-4", "name": "x"}),
        ("POST", "/items", t1, {"sku": "d-4", "name": "x", "unit_cost": "1", "supplier_id": "abc"}),
        ("POST", "/items", t1, {"sku": "d-4", "name": "x", "unit_cost": "1", "supplier_id": 42}),
        ("POST", "/items", t1, b"{not json"),
        ("GET", "/items", t1, None),
        ("GET", "/items?limit=2", t1, None),
        ("GET", "/items?limit=2&after=2", t1, None),
        ("GET", "/items?limit=0", t1, None),
        ("GET", "/items/1", t1, None),
        ("GET", "/items/1", t2, None),
        ("PATCH", "/items/2", t1, {"name": "Bolt XL"}),
        ("PATCH", "/items/2", t1, {"unit_cost": "0.1234"}),
        ("PATCH", "/items/2", t1, {"unit_cost": "0.12345"}),
        ("PATCH", "/items/2", t1, {"sku": "nope"}),
        ("POST", "/items/1/movements", t1, {"warehouse": "WH-1", "kind": "receipt", "quantity": 40}),
        ("POST", "/items/1/movements", t1, {"warehouse": "WH-1", "kind": "receipt", "quantity": "5"}),
        ("POST", "/items/1/movements", t1, {"warehouse": "WH-1", "kind": "sale", "quantity": -50}),
        ("POST", "/items/1/movements", t1, {"warehouse": "WH-1", "kind": "sale", "quantity": -12}),
        ("POST", "/items/1/movements", t1, {"warehouse": "WH-1", "kind": "adjustment", "quantity": -3, "reason": " broken "}),
        ("POST", "/items/1/movements", t1, {"warehouse": "WH-1", "kind": "adjustment", "quantity": 1}),
        ("POST", "/items/1/movements", t1, {"warehouse": "WH-1", "kind": "theft", "quantity": 1}),
        ("POST", "/items/1/movements", t1, {"warehouse": "WH-1", "kind": "receipt", "quantity": 0}),
        ("POST", "/items/2/movements", t1, {"warehouse": "WH-2", "kind": "receipt", "quantity": 7}),
        ("POST", "/items/3/movements", t1, {"warehouse": "WH-1", "kind": "receipt", "quantity": 3}),
        ("GET", "/items/1/movements", t1, None),
        ("GET", "/items/1/stock", t1, None),
        ("GET", "/items/2/stock", t1, None),
        ("GET", "/reports/valuation?warehouse=WH-1", t1, None),
        ("GET", "/reports/valuation?warehouse=WH-2", t1, None),
        ("GET", "/reports/valuation", t1, None),
        ("GET", "/reports/valuation?warehouse=WH-1", ro, None),
        ("DELETE", "/items/1", t1, None),
    ]
    return r


def settings_cases() -> list[object]:
    from app.settings import Settings, get_settings
    out: list[object] = []
    old = os.getcwd()
    saved = {k: v for k, v in os.environ.items() if k.startswith("INVENTORY_")}
    for k in saved:
        del os.environ[k]
    with tempfile.TemporaryDirectory() as tmp:
        os.chdir(tmp)
        try:
            out.append(get_settings().model_dump())
            with open(".env", "w", encoding="utf-8") as f:
                f.write("# local\nINVENTORY_PORT=9001\nINVENTORY_DB_PATH='var/dev.db'\nINVENTORY_DEBUG=yes\n")
            out.append(get_settings().model_dump())
            os.environ["INVENTORY_PORT"] = "9002"
            os.environ["INVENTORY_PAGE_SIZE"] = "100"
            out.append(get_settings().model_dump())
            out.append(Settings(host="0.0.0.0").model_dump())
            os.environ["INVENTORY_PAGE_SIZE"] = "0"
            try:
                get_settings()
                out.append("no error")
            except ValueError as exc:
                out.append(f"{type(exc).__name__}: {exc}")
        finally:
            os.chdir(old)
            for k in [k for k in os.environ if k.startswith("INVENTORY_")]:
                del os.environ[k]
            os.environ.update(saved)
    return out


def main() -> None:
    conn = connect(":memory:")
    upgrade(conn)
    t1 = issue_token(conn, user="g1", org_id=1, token="golden-1")
    t2 = issue_token(conn, user="g2", org_id=2, token="golden-2")
    ro = issue_token(conn, user="ro", org_id=1, scopes=[INVENTORY_READ], token="golden-ro")
    api = create_app(conn)
    responses = []
    for method, url, tok, body in requests(t1, t2, ro):
        r = api.request(method, url, token=tok, body=body)
        responses.append({"req": f"{method} {url}", "status": r.status, "headers": r.headers,
                          "body": r.content().decode()})
    print(json.dumps({"responses": responses, "settings": settings_cases()}, indent=1, default=str))


main()
