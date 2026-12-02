"""CSV exports, streamed (the body is produced by a generator, batch by batch)."""
from __future__ import annotations

import csv
import io
import sqlite3
from collections.abc import Iterable, Iterator
from datetime import UTC, datetime

from app.api.deps import load_warehouse
from app.auth.scopes import INVENTORY_READ
from app.http import Context, HTTPError, Request, Response, Route
from app.repositories.exports import iter_stock_rows

STOCK_HEADER = ("sku", "name", "warehouse", "quantity", "reserved", "available", "updated_at")
_FORMULA_PREFIXES = ("=", "+", "-", "@")


def neutralise(value: str) -> str:
    """CSV formula-injection guard: text starting with = + - @ is prefixed with a single quote."""
    return "'" + value if value.startswith(_FORMULA_PREFIXES) else value


def parse_since(raw: str | None) -> str | None:
    """ISO-8601 -> the stored UTC format (YYYY-MM-DDTHH:MM:SSZ); naive values are UTC."""
    if raw is None or raw == "":
        return None
    try:
        dt = datetime.fromisoformat(raw)
    except ValueError as exc:
        raise HTTPError(422, "invalid_updated_since", "updated_since must be ISO-8601") from exc
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def stock_csv_chunks(batches: Iterable[list[sqlite3.Row]]) -> Iterator[bytes]:
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\r\n")
    writer.writerow(STOCK_HEADER)
    for batch in batches:
        for r in batch:
            writer.writerow((neutralise(r["sku"]), neutralise(r["name"]), neutralise(r["warehouse"]), r["quantity"],
                             r["reserved"], r["quantity"] - r["reserved"], r["updated_at"]))
        yield buf.getvalue().encode("utf-8")
        buf.seek(0)
        buf.truncate(0)
    if buf.tell():
        yield buf.getvalue().encode("utf-8")


def stock_csv(ctx: Context, req: Request) -> Response:
    code = req.query.get("warehouse")
    if not code:
        raise HTTPError(422, "warehouse_required")
    wh = load_warehouse(ctx, code)
    since = parse_since(req.query.get("updated_since"))
    headers = {"content-type": "text/csv; charset=utf-8",
               "content-disposition": f'attachment; filename="stock-{wh.code}.csv"'}
    return Response(200, headers, stream=stock_csv_chunks(iter_stock_rows(ctx.conn, wh.id, since)))


ROUTES = [Route("GET", "/exports/stock.csv", stock_csv, INVENTORY_READ)]
