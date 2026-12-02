import type { Db } from './db.ts';
import { error, header, type Request, type Response } from './http.ts';
import { matchRoute } from './routes.ts';

export type { Request, Response } from './http.ts';

export interface AppState {
  db: Db;
  now: () => number;
  rateLimit: { limit: number; windowMs: number };
  windows: Map<string, { start: number; count: number }>;
}

export function createState(db: Db, opts: { now?: () => number; limit?: number; windowMs?: number } = {}): AppState {
  return { db, now: opts.now ?? Date.now, rateLimit: { limit: opts.limit ?? 100, windowMs: opts.windowMs ?? 60_000 }, windows: new Map() };
}

/** Fixed-window rate limit per tenant: returns the seconds to wait, or 0 when the request may proceed. */
function throttle(s: AppState, tenant: string): number {
  const now = s.now();
  let w = s.windows.get(tenant);
  if (!w || now - w.start >= s.rateLimit.windowMs) {
    w = { start: now, count: 0 };
    s.windows.set(tenant, w);
  }
  w.count++;
  return w.count > s.rateLimit.limit ? Math.ceil((w.start + s.rateLimit.windowMs - now) / 1000) : 0;
}

export function handle(s: AppState, req: Request): Response {
  const url = new URL(req.url, 'http://local');
  const found = matchRoute(req.method, url.pathname);
  if (!found) return error(404, 'route_not_found');
  const tenant = header(req, 'x-tenant-id');
  if (!tenant || !/^[\w-]{1,64}$/.test(tenant)) return error(401, 'missing_tenant');
  const wait = throttle(s, tenant);
  if (wait > 0) return error(429, 'rate_limited', { 'retry-after': String(wait) });
  return found.route.handler({ db: s.db, req, url, tenant, params: found.params });
}
