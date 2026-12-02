import type { Queryable } from '../../db/pool.ts';

export interface Order {
  id: string;
  customer_id: string;
  total_cents: number;
  created_at: string;
  status: string;
}

/** Repository pattern: all SQL for a module lives here; callers get domain objects. */
export class OrdersRepository {
  private readonly db: Queryable;

  constructor(db: Queryable) {
    this.db = db;
  }

  findById(tenantId: string, id: string): Order | undefined {
    return this.db.query<Order>(
      'SELECT id, customer_id, total_cents, created_at, status FROM orders WHERE tenant_id = ? AND id = ?',
      [tenantId, id],
    )[0];
  }
}
