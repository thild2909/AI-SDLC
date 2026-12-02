import { pool } from './db/pool.ts';
import { requireTenant } from './auth.ts';
import { error, type Request, type Response } from './http.ts';
import type { Route } from './router.ts';
import { OrdersRepository } from './modules/orders/orders.repository.ts';
import { CustomersRepository } from './modules/customers/customers.repository.ts';
import { InvoicesRepository } from './modules/invoices/invoices.repository.ts';
import { orderRoutes } from './routes/orders.ts';
import { customerRoutes } from './routes/customers.ts';
import { invoiceRoutes } from './routes/invoices.ts';

export type { Request, Response } from './http.ts';

// Composition root: the only place that wires the pool into repositories.
const customers = new CustomersRepository(pool);
const invoices = new InvoicesRepository(pool);
const routes: Route[] = [
  ...orderRoutes(new OrdersRepository(pool)),
  ...customerRoutes(customers, invoices),
  ...invoiceRoutes(invoices, customers),
];

export function handle(req: Request): Response {
  const url = new URL(req.url, 'http://local');
  if (!url.pathname.startsWith('/v1/')) return error(404, 'route_not_found');
  const tenant = requireTenant(req);
  if (!tenant) return error(401, 'missing_tenant');
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = url.pathname.match(r.pattern);
    if (m) return r.handler({ req, url, tenant, params: m.slice(1) });
  }
  return error(404, 'route_not_found');
}
