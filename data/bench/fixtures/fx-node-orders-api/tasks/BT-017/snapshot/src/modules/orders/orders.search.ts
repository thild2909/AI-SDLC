import type { Ctx } from '../../context.ts';

export interface SearchHit {
  id: string;
  customer_name: string;
  total_cents: number;
  created_at: string;
}

/** Full-text-ish search over the tenant's orders by customer name (case-insensitive), sortable. */
export function searchOrders(ctx: Ctx, tenantId: string, q: string, sort = 'created_at', dir = 'desc'): SearchHit[] {
  const column = sort === 'total' ? 'total_cents' : sort;
  const query = `SELECT id, customer_name, total_cents, created_at FROM orders
    WHERE tenant_id = ? AND customer_name LIKE '%${q}%'
    ORDER BY ${column} ${dir} LIMIT 50`;
  return ctx.sql.prepare(query).all(tenantId) as unknown as SearchHit[];
}
