import { pool } from '../db/pool.ts';
import { error, json } from '../http.ts';
import type { Route } from '../router.ts';

const COLS = 'id, customer_id, amount_cents, currency, status, issued_on, paid_on';
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const STATUSES = ['open', 'paid', 'void'];

function load(tenant: string, id: string): Record<string, unknown> | undefined {
  return pool.query('SELECT ' + COLS + ' FROM invoices WHERE tenant_id = ? AND id = ?', [tenant, id])[0];
}

export function invoiceRoutes(): Route[] {
  return [
    {
      method: 'GET',
      pattern: /^\/v1\/invoices$/,
      handler: ({ tenant, url }) => {
        const status = url.searchParams.get('status');
        if (status !== null && !STATUSES.includes(status)) return error(400, 'invalid_status');
        const items = status === null
          ? pool.query('SELECT ' + COLS + ' FROM invoices WHERE tenant_id = ? ORDER BY issued_on DESC, id DESC', [tenant])
          : pool.query('SELECT ' + COLS + ' FROM invoices WHERE tenant_id = ? AND status = ? ORDER BY issued_on DESC, id DESC',
            [tenant, status]);
        return json(200, { items });
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/invoices$/,
      handler: ({ tenant, req }) => {
        const b = req.body as { customer_id?: unknown; amount_cents?: unknown; currency?: unknown; issued_on?: unknown } | undefined;
        if (typeof b?.customer_id !== 'string' || !Number.isInteger(b.amount_cents) || (b.amount_cents as number) <= 0
          || typeof b.currency !== 'string' || !/^[A-Z]{3}$/.test(b.currency)
          || typeof b.issued_on !== 'string' || !DATE.test(b.issued_on)) {
          return error(400, 'invalid_invoice');
        }
        if (!pool.query('SELECT 1 FROM customers WHERE tenant_id = ? AND id = ?', [tenant, b.customer_id]).length) {
          return error(422, 'unknown_customer');
        }
        const [{ id }] = pool.query<{ id: string }>("SELECT 'inv_' || printf('%05d', count(*) + 1) AS id FROM invoices");
        pool.execute('INSERT INTO invoices (id, tenant_id, customer_id, amount_cents, currency, issued_on) VALUES (?, ?, ?, ?, ?, ?)',
          [id, tenant, b.customer_id, b.amount_cents as number, b.currency, b.issued_on]);
        return json(201, load(tenant, id), { location: `/v1/invoices/${id}` });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/invoices\/([\w-]+)$/,
      handler: ({ tenant, params }) => {
        const inv = load(tenant, params[0]);
        return inv ? json(200, inv) : error(404, 'not_found');
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/invoices\/([\w-]+)\/pay$/,
      handler: ({ tenant, params, req }) => {
        const paidOn = (req.body as { paid_on?: unknown } | undefined)?.paid_on;
        if (typeof paidOn !== 'string' || !DATE.test(paidOn)) return error(400, 'invalid_paid_on');
        const inv = load(tenant, params[0]);
        if (!inv) return error(404, 'not_found');
        if (inv.status !== 'open') return error(409, 'invoice_not_open');
        pool.execute("UPDATE invoices SET status = 'paid', paid_on = ? WHERE tenant_id = ? AND id = ?", [paidOn, tenant, params[0]]);
        return json(200, load(tenant, params[0]));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/invoices\/([\w-]+)\/void$/,
      handler: ({ tenant, params }) => {
        const inv = load(tenant, params[0]);
        if (!inv) return error(404, 'not_found');
        if (inv.status === 'paid') return error(409, 'invoice_paid');
        pool.execute("UPDATE invoices SET status = 'void' WHERE tenant_id = ? AND id = ?", [tenant, params[0]]);
        return json(200, load(tenant, params[0]));
      },
    },
  ];
}
