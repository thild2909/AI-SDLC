import { error, json } from '../http.ts';
import type { Route } from '../router.ts';
import type { CustomersRepository } from '../modules/customers/customers.repository.ts';
import type { InvoicesRepository } from '../modules/invoices/invoices.repository.ts';

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function customerRoutes(customers: CustomersRepository, invoices: InvoicesRepository): Route[] {
  return [
    {
      method: 'GET',
      pattern: /^\/v1\/customers$/,
      handler: ({ tenant, url }) => {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 10) || 10, 1), 50);
        const offset = Math.max(Number(url.searchParams.get('offset') ?? 0) || 0, 0);
        return json(200, { items: customers.list(tenant, limit, offset), total: customers.count(tenant), limit, offset });
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/customers$/,
      handler: ({ tenant, req }) => {
        const b = req.body as { name?: unknown; email?: unknown } | undefined;
        if (typeof b?.name !== 'string' || !b.name.trim() || typeof b.email !== 'string' || !EMAIL.test(b.email)) {
          return error(400, 'invalid_customer');
        }
        const email = b.email.toLowerCase();
        if (customers.emailTaken(tenant, email)) return error(409, 'email_taken');
        const c = customers.create(tenant, b.name.trim(), email);
        return json(201, c, { location: `/v1/customers/${c.id}` });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/customers\/([\w-]+)$/,
      handler: ({ tenant, params }) => {
        const c = customers.findById(tenant, params[0]);
        return c ? json(200, c) : error(404, 'not_found');
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/customers\/([\w-]+)\/invoices$/,
      handler: ({ tenant, params }) => {
        if (!customers.exists(tenant, params[0])) return error(404, 'not_found');
        return json(200, { items: invoices.listByCustomer(tenant, params[0]) });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/customers\/([\w-]+)\/balance$/,
      handler: ({ tenant, params }) => {
        if (!customers.exists(tenant, params[0])) return error(404, 'not_found');
        return json(200, { customer_id: params[0], ...customers.balance(tenant, params[0]) });
      },
    },
  ];
}
