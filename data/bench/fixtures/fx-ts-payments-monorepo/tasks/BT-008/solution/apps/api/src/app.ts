import type { Ctx } from './ctx.ts';
import { problem, type Request, type Response, type Route } from './http.ts';
import { chargeRoutes } from './routes/charges.ts';
import { reportRoutes } from './routes/reports.ts';
import { webhookRoutes } from './routes/webhooks.ts';

export type { Request, Response } from './http.ts';

const routes: Route[] = [...chargeRoutes, ...reportRoutes, ...webhookRoutes];

/** Pure request handler (no sockets): main.ts adapts node:http to it, tests call it directly. */
export async function handle(ctx: Ctx, req: Request): Promise<Response> {
  const url = new URL(req.url, 'http://local');
  const merchantId = req.headers?.['x-merchant-id'];
  if (!merchantId) return problem(401, 'UNAUTHENTICATED', 'x-merchant-id header required');
  let pathMatched = false;
  for (const route of routes) {
    const m = url.pathname.match(route.pattern);
    if (!m) continue;
    pathMatched = true;
    if (route.method !== req.method) continue;
    return route.handler({ ctx, req, url, merchantId, params: { ...(m.groups ?? {}) } });
  }
  return pathMatched ? problem(405, 'METHOD_NOT_ALLOWED', 'method not allowed') : problem(404, 'ROUTE_NOT_FOUND', 'route not found');
}
