import type { Ctx } from './context.ts';
import { requireTenant } from './auth.ts';
import { error, json, type Request, type Response } from './http.ts';
import { getOrder } from './modules/orders/orders.repository.ts';
import { InvalidSortError, searchOrders } from './modules/orders/orders.search.ts';

export type { Request, Response } from './http.ts';

export function handle(ctx: Ctx, req: Request): Response {
  try {
    return route(ctx, req);
  } catch {
    return error(500, 'internal');
  }
}

function route(ctx: Ctx, req: Request): Response {
  const u = new URL(req.url, 'http://local');
  if (!u.pathname.startsWith('/v1/')) return error(404, 'route_not_found');
  const tenant = requireTenant(req);
  if (!tenant) return error(401, 'missing_tenant');

  if (req.method === 'GET' && u.pathname === '/v1/orders/search') {
    const p = u.searchParams;
    try {
      return json(200, { items: searchOrders(ctx, tenant, p.get('q') ?? '', p.get('sort') ?? undefined, p.get('dir') ?? undefined) });
    } catch (e) {
      if (e instanceof InvalidSortError) return error(400, 'INVALID_SORT');
      throw e;
    }
  }
  const m = u.pathname.match(/^\/v1\/orders\/([\w-]+)$/);
  if (req.method === 'GET' && m) {
    const o = getOrder(ctx, tenant, m[1]);
    return o ? json(200, o) : error(404, 'not_found');
  }
  return error(404, 'route_not_found');
}
