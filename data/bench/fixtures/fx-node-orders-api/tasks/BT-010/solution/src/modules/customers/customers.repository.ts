import type { Queryable } from '../../db/pool.ts';

export interface Customer {
  id: string;
  name: string;
  email: string;
}

export interface Balance {
  open_cents: number;
  paid_cents: number;
  invoices: number;
}

export class CustomersRepository {
  private readonly db: Queryable;

  constructor(db: Queryable) {
    this.db = db;
  }

  list(tenantId: string, limit: number, offset: number): Customer[] {
    return this.db.query<Customer>(
      'SELECT id, name, email FROM customers WHERE tenant_id = ? ORDER BY name, id LIMIT ? OFFSET ?', [tenantId, limit, offset]);
  }

  count(tenantId: string): number {
    return this.db.query<{ n: number }>('SELECT count(*) AS n FROM customers WHERE tenant_id = ?', [tenantId])[0].n;
  }

  findById(tenantId: string, id: string): Customer | undefined {
    return this.db.query<Customer>('SELECT id, name, email FROM customers WHERE tenant_id = ? AND id = ?', [tenantId, id])[0];
  }

  exists(tenantId: string, id: string): boolean {
    return this.db.query('SELECT 1 FROM customers WHERE tenant_id = ? AND id = ?', [tenantId, id]).length > 0;
  }

  emailTaken(tenantId: string, email: string): boolean {
    return this.db.query('SELECT 1 FROM customers WHERE tenant_id = ? AND email = ?', [tenantId, email]).length > 0;
  }

  /** Inserts with the next global id (cus_NNNN) and returns it. */
  create(tenantId: string, name: string, email: string): Customer {
    const [{ id }] = this.db.query<{ id: string }>("SELECT 'cus_' || printf('%04d', count(*) + 1) AS id FROM customers");
    this.db.execute('INSERT INTO customers (id, tenant_id, name, email) VALUES (?, ?, ?, ?)', [id, tenantId, name, email]);
    return { id, name, email };
  }

  balance(tenantId: string, id: string): Balance {
    return this.db.query<Balance>(
      `SELECT coalesce(sum(CASE WHEN status = 'open' THEN amount_cents END), 0) AS open_cents,
              coalesce(sum(CASE WHEN status = 'paid' THEN amount_cents END), 0) AS paid_cents,
              count(*) AS invoices
       FROM invoices WHERE tenant_id = ? AND customer_id = ?`, [tenantId, id])[0];
  }
}
