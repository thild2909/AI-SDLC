import type { Queryable } from '../../db/pool.ts';

export type InvoiceStatus = 'open' | 'paid' | 'void';

export interface Invoice {
  id: string;
  customer_id: string;
  amount_cents: number;
  currency: string;
  status: InvoiceStatus;
  issued_on: string;
  paid_on: string | null;
}

export interface NewInvoice {
  customer_id: string;
  amount_cents: number;
  currency: string;
  issued_on: string;
}

const SELECT = 'SELECT id, customer_id, amount_cents, currency, status, issued_on, paid_on FROM invoices';

export class InvoicesRepository {
  private readonly db: Queryable;

  constructor(db: Queryable) {
    this.db = db;
  }

  list(tenantId: string, status?: InvoiceStatus): Invoice[] {
    return status === undefined
      ? this.db.query<Invoice>(SELECT + ' WHERE tenant_id = ? ORDER BY issued_on DESC, id DESC', [tenantId])
      : this.db.query<Invoice>(SELECT + ' WHERE tenant_id = ? AND status = ? ORDER BY issued_on DESC, id DESC', [tenantId, status]);
  }

  listByCustomer(tenantId: string, customerId: string): Invoice[] {
    return this.db.query<Invoice>(SELECT + ' WHERE tenant_id = ? AND customer_id = ? ORDER BY issued_on DESC, id DESC',
      [tenantId, customerId]);
  }

  findById(tenantId: string, id: string): Invoice | undefined {
    return this.db.query<Invoice>(SELECT + ' WHERE tenant_id = ? AND id = ?', [tenantId, id])[0];
  }

  create(tenantId: string, inv: NewInvoice): Invoice {
    const [{ id }] = this.db.query<{ id: string }>("SELECT 'inv_' || printf('%05d', count(*) + 1) AS id FROM invoices");
    this.db.execute('INSERT INTO invoices (id, tenant_id, customer_id, amount_cents, currency, issued_on) VALUES (?, ?, ?, ?, ?, ?)',
      [id, tenantId, inv.customer_id, inv.amount_cents, inv.currency, inv.issued_on]);
    return this.findById(tenantId, id) as Invoice;
  }

  markPaid(tenantId: string, id: string, paidOn: string): void {
    this.db.execute("UPDATE invoices SET status = 'paid', paid_on = ? WHERE tenant_id = ? AND id = ?", [paidOn, tenantId, id]);
  }

  markVoid(tenantId: string, id: string): void {
    this.db.execute("UPDATE invoices SET status = 'void' WHERE tenant_id = ? AND id = ?", [tenantId, id]);
  }
}
