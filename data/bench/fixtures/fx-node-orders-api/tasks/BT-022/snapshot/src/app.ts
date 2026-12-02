import type { Ctx } from './context.ts';
import { requireTenant } from './auth.ts';
import { error, json, type Request, type Response } from './http.ts';
import { addItem, orderSummary } from './modules/orders/orders.summary.ts';

export type { Request, Response } from './http.ts';

export function handle(ctx: Ctx, req: Request): Response {
  const u = new URL(req.url, 'http://local');
  if (!u.pathname.startsWith('/v1/')) return error(404, 'route_not_found');
  const tenant = requireTenant(req);
  if (!tenant) return error(401, 'missing_tenant');

  const m = u.pathname.match(/^\/v1\/orders\/([\w-]+)(\/summary|\/items)?$/);
  if (m && req.method === 'GET' && m[2] === undefined) {
    const o = ctx.sql.prepare('SELECT id, customer_id, customer_name, total_cents, created_at, status FROM orders WHERE tenant_id = ? AND id = ?')
      .get(tenant, m[1]);
    return o ? json(200, o) : error(404, 'not_found');
  }
  if (m && req.method === 'GET' && m[2] === '/summary') {
    const s = orderSummary(ctx, tenant, m[1]);
    return s ? json(200, s) : error(404, 'not_found');
  }
  if (m && req.method === 'POST' && m[2] === '/items') {
    const b = req.body as { sku?: unknown; qty?: unknown } | undefined;
    if (typeof b?.sku !== 'string' || !Number.isInteger(b.qty) || (b.qty as number) < 1) return error(400, 'invalid_item');
    const r = addItem(ctx, tenant, m[1], b.sku, b.qty as number);
    if (r === 'not_found') return error(404, 'not_found');
    if (r === 'unknown_sku') return error(422, 'unknown_sku');
    return json(201, { order_id: m[1], sku: b.sku, qty: b.qty });
  }
  return error(404, 'route_not_found');
}
