import type { Ctx } from './context.ts';
import { requireTenant } from './auth.ts';
import { error, json, type Request, type Response } from './http.ts';
import { createOrder, getOrder, transition, type Transition } from './modules/orders/orders.repository.ts';

export type { Request, Response } from './http.ts';

export function handle(ctx: Ctx, req: Request): Response {
  const u = new URL(req.url, 'http://local');
  if (!u.pathname.startsWith('/v1/')) return error(404, 'route_not_found');
  const tenant = requireTenant(req);
  if (!tenant) return error(401, 'missing_tenant');

  if (req.method === 'POST' && u.pathname === '/v1/orders') {
    const b = req.body as { customer_id?: unknown; total_cents?: unknown } | undefined;
    if (typeof b?.customer_id !== 'string' || !Number.isInteger(b.total_cents)) return error(400, 'invalid_order');
    return json(201, createOrder(ctx, tenant, b.customer_id, b.total_cents as number));
  }
  const t = u.pathname.match(/^\/v1\/orders\/([\w-]+)\/(pay|ship|cancel)$/);
  if (req.method === 'POST' && t) {
    const r = transition(ctx, tenant, t[1], t[2] as Transition);
    if (r === 'not_found') return error(404, 'not_found');
    if (r === 'conflict') return error(409, 'illegal_transition');
    return json(200, r);
  }
  const m = u.pathname.match(/^\/v1\/orders\/([\w-]+)$/);
  if (req.method === 'GET' && m) {
    const o = getOrder(ctx, tenant, m[1]);
    return o ? json(200, o) : error(404, 'not_found');
  }
  return error(404, 'route_not_found');
}
