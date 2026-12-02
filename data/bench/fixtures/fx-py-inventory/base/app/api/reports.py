"""Report routes."""
from __future__ import annotations

from app.api.deps import load_warehouse
from app.auth.scopes import REPORTS_READ
from app.http import Context, HTTPError, Request, Response, Route, json_response
from app.schemas.reports import ValuationLineOut, ValuationOut
from app.services.valuation import money, warehouse_valuation


def valuation(ctx: Context, req: Request) -> Response:
    code = req.query.get("warehouse")
    if not code:
        raise HTTPError(422, "warehouse_required")
    load_warehouse(ctx, code)
    v = warehouse_valuation(ctx.conn, ctx.org_id, code)
    out = ValuationOut(warehouse=v.warehouse, total=money(v.total),
                       lines=[ValuationLineOut(sku=x.sku, name=x.name, quantity=x.quantity, value=money(x.value))
                              for x in v.lines])
    return json_response(200, out.model_dump())


ROUTES = [Route("GET", "/reports/valuation", valuation, REPORTS_READ)]
