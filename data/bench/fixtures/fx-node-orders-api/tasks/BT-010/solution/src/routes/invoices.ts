import { error, json } from '../http.ts';
import type { Route } from '../router.ts';
import type { CustomersRepository } from '../modules/customers/customers.repository.ts';
import type { InvoiceStatus, InvoicesRepository } from '../modules/invoices/invoices.repository.ts';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const STATUSES: string[] = ['open', 'paid', 'void'];

export function invoiceRoutes(invoices: InvoicesRepository, customers: CustomersRepository): Route[] {
  return [
    {
      method: 'GET',
      pattern: /^\/v1\/invoices$/,
      handler: ({ tenant, url }) => {
        const status = url.searchParams.get('status');
        if (status !== null && !STATUSES.includes(status)) return error(400, 'invalid_status');
        return json(200, { items: invoices.list(tenant, status === null ? undefined : status as InvoiceStatus) });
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
        if (!customers.exists(tenant, b.customer_id)) return error(422, 'unknown_customer');
        const inv = invoices.create(tenant, { customer_id: b.customer_id, amount_cents: b.amount_cents as number,
          currency: b.currency, issued_on: b.issued_on });
        return json(201, inv, { location: `/v1/invoices/${inv.id}` });
      },
    },
    {
      method: 'GET',
      pattern: /^\/v1\/invoices\/([\w-]+)$/,
      handler: ({ tenant, params }) => {
        const inv = invoices.findById(tenant, params[0]);
        return inv ? json(200, inv) : error(404, 'not_found');
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/invoices\/([\w-]+)\/pay$/,
      handler: ({ tenant, params, req }) => {
        const paidOn = (req.body as { paid_on?: unknown } | undefined)?.paid_on;
        if (typeof paidOn !== 'string' || !DATE.test(paidOn)) return error(400, 'invalid_paid_on');
        const inv = invoices.findById(tenant, params[0]);
        if (!inv) return error(404, 'not_found');
        if (inv.status !== 'open') return error(409, 'invoice_not_open');
        invoices.markPaid(tenant, params[0], paidOn);
        return json(200, invoices.findById(tenant, params[0]));
      },
    },
    {
      method: 'POST',
      pattern: /^\/v1\/invoices\/([\w-]+)\/void$/,
      handler: ({ tenant, params }) => {
        const inv = invoices.findById(tenant, params[0]);
        if (!inv) return error(404, 'not_found');
        if (inv.status === 'paid') return error(409, 'invoice_paid');
        invoices.markVoid(tenant, params[0]);
        return json(200, invoices.findById(tenant, params[0]));
      },
    },
  ];
}
