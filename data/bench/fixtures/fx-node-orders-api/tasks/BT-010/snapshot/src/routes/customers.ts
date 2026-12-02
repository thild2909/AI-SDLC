import { pool } from '../db/pool.ts';
import { error, json } from '../http.ts';
import type { Route } from '../router.ts';

interface CustomerRow {
  id: string;
  name: string;
  email: string;
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function customerRoutes(): Route[] {
  return [
    {
      method: 'GET',
      pattern: /^\/v1\/customers$/,
      handler: ({ tenant, url }) => {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 10) || 10, 1), 50);
        const offset = Math.max(Number(url.searchParams.get('offset') ?? 0) || 0, 0);
        const items = pool.query<CustomerRow>(
          'SELECT id, name, email FROM customers WHERE tenant_id = ? ORDER BY name, id LIMIT ? OFFSET ?', [tenant, limit, offset]);
        const [{ n }] = pool.query<{ n: number }>('SELECT count(*) AS n FROM customers WHERE tenant_id = ?', [tenant]);
        return json(200, { items, total: n, limit, offset });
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
        if (pool.query('SELECT 1 FROM customers WHERE tenant_id = ? AND email = ?', [tenant, email]).length) {
          return error(409, 'email_taken');
        }
        const [{ id }] = pool.query<{ id: string }>("SELECT 'cus_' || printf('%04d', count(*) + 1) AS id FROM customers");
        pool.execute('INSERT INTO customers (id, tenant_id, name, email) VALUES (?, ?, ?, ?)', [id, tenant, b.name.trim(), email]);
        return json(201, { id, name: b.name.trim(), email }, { location: `/v1/customers/${id}` });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/customers\/([\w-]+)$/,
      handler: ({ tenant, params }) => {
        const [c] = pool.query<CustomerRow>('SELECT id, name, email FROM customers WHERE tenant_id = ? AND id = ?', [tenant, params[0]]);
        return c ? json(200, c) : error(404, 'not_found');
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/customers\/([\w-]+)\/invoices$/,
      handler: ({ tenant, params }) => {
        if (!pool.query('SELECT 1 FROM customers WHERE tenant_id = ? AND id = ?', [tenant, params[0]]).length) {
          return error(404, 'not_found');
        }
        const items = pool.query(
          `SELECT id, customer_id, amount_cents, currency, status, issued_on, paid_on FROM invoices
           WHERE tenant_id = ? AND customer_id = ? ORDER BY issued_on DESC, id DESC`, [tenant, params[0]]);
        return json(200, { items });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/customers\/([\w-]+)\/balance$/,
      handler: ({ tenant, params }) => {
        if (!pool.query('SELECT 1 FROM customers WHERE tenant_id = ? AND id = ?', [tenant, params[0]]).length) {
          return error(404, 'not_found');
        }
        const [row] = pool.query<{ open_cents: number; paid_cents: number; invoices: number }>(
          `SELECT coalesce(sum(CASE WHEN status = 'open' THEN amount_cents END), 0) AS open_cents,
                  coalesce(sum(CASE WHEN status = 'paid' THEN amount_cents END), 0) AS paid_cents,
                  count(*) AS invoices
           FROM invoices WHERE tenant_id = ? AND customer_id = ?`, [tenant, params[0]]);
        return json(200, { customer_id: params[0], ...row });
      },
    },
  ];
}
