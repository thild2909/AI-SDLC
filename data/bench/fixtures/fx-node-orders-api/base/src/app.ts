import type { Db } from './db.ts';
import { getOrder, listOrders } from './modules/orders/orders.repository.ts';

export interface Request {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
}

export interface Response {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

const json = (status: number, body: unknown): Response => ({ status, headers: { 'content-type': 'application/json' }, body });

export function handle(db: Db, req: Request): Response {
  const u = new URL(req.url, 'http://local');
  if (req.method === 'GET' && u.pathname === '/v1/orders') {
    const limit = Math.min(Math.max(Number(u.searchParams.get('limit') ?? 20) || 20, 1), 100);
    try {
      return json(200, listOrders(db, limit, u.searchParams.get('cursor') ?? undefined));
    } catch {
      return json(400, { error: 'invalid_cursor' });
    }
  }
  const m = u.pathname.match(/^\/v1\/orders\/([\w-]+)$/);
  if (req.method === 'GET' && m) {
    const o = getOrder(db, m[1]);
    return o ? json(200, o) : json(404, { error: 'not_found' });
  }
  return json(404, { error: 'route_not_found' });
}
