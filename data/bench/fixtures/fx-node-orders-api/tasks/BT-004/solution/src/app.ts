import type { Ctx } from './context.ts';
import { requireTenant } from './auth.ts';
import { error, header, json, type Request, type Response } from './http.ts';
import { requestHash, withIdempotency } from './modules/idempotency/idempotency.ts';
import { getOrder, listOrders } from './modules/orders/orders.repository.ts';
import { createOrder, parseCreateOrder } from './modules/orders/orders.service.ts';

export type { Request, Response } from './http.ts';

export async function handle(ctx: Ctx, req: Request): Promise<Response> {
  const u = new URL(req.url, 'http://local');
  if (!u.pathname.startsWith('/v1/')) return error(404, 'route_not_found');
  const tenant = requireTenant(req);
  if (!tenant) return error(401, 'missing_tenant');

  if (u.pathname === '/v1/orders') {
    if (req.method === 'GET') {
      const limit = Math.min(Math.max(Number(u.searchParams.get('limit') ?? 20) || 20, 1), 100);
      return json(200, { items: listOrders(ctx, tenant, limit) });
    }
    if (req.method === 'POST') {
      const key = header(req, 'idempotency-key');
      return withIdempotency(ctx, tenant, key, requestHash('POST', u.pathname, req.body), async () => {
        const input = parseCreateOrder(req.body);
        if (!input) return error(400, 'invalid_order');
        return json(201, await createOrder(ctx, tenant, input));
      });
    }
  }
  const m = u.pathname.match(/^\/v1\/orders\/([\w-]+)$/);
  if (req.method === 'GET' && m) {
    const o = getOrder(ctx, tenant, m[1]);
    return o ? json(200, o) : error(404, 'not_found');
  }
  return error(404, 'route_not_found');
}
