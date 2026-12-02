import type { Db } from './db.ts';
import { error, json, type Request, type Response } from './http.ts';
import { getOrder, listOrders } from './modules/orders/orders.repository.ts';
import { cancelOrder } from './modules/orders/orders.commands.ts';
import { toDto } from './modules/orders/orders.dto.ts';

export interface RouteContext {
  db: Db;
  req: Request;
  url: URL;
  tenant: string;
  params: Record<string, string>;
}

export interface Route {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** path template, `:name` segments are parameters */
  path: string;
  handler: (c: RouteContext) => Response;
}

/** The router table: every route the API serves is registered here. */
export const routes: Route[] = [
  {
    method: 'GET',
    path: '/v1/orders',
    handler: ({ db, url }) => {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 20) || 20, 1), 100);
      try {
        const page = listOrders(db, limit, url.searchParams.get('cursor') ?? undefined);
        return json(200, { items: page.items.map(toDto), next_cursor: page.next_cursor });
      } catch {
        return error(400, 'invalid_cursor');
      }
    },
  },
  {
    method: 'GET',
    path: '/v1/orders/:id',
    handler: ({ db, params }) => {
      const o = getOrder(db, params.id);
      return o ? json(200, toDto(o)) : error(404, 'not_found');
    },
  },
  {
    method: 'POST',
    path: '/v1/orders/:id/cancel',
    handler: ({ db, params }) => {
      const r = cancelOrder(db, params.id);
      if (r === 'not_found') return error(404, 'not_found');
      if (r === 'not_cancellable') return error(409, 'not_cancellable');
      return json(200, toDto(r));
    },
  },
];

export function matchRoute(method: string, pathname: string): { route: Route; params: Record<string, string> } | undefined {
  for (const route of routes) {
    if (route.method !== method) continue;
    const names: string[] = [];
    const re = new RegExp('^' + route.path.replace(/:(\w+)/g, (_, n: string) => { names.push(n); return '([\\w-]+)'; }) + '$');
    const m = pathname.match(re);
    if (m) return { route, params: Object.fromEntries(names.map((n, i) => [n, m[i + 1]])) };
  }
  return undefined;
}
