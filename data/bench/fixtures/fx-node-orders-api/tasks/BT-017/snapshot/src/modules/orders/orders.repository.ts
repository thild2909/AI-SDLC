import type { Ctx } from '../../context.ts';

export interface OrderRow {
  id: string;
  tenant_id: string;
  customer_id: string;
  customer_name: string;
  total_cents: number;
  created_at: string;
  status: string;
}

export function getOrder(ctx: Ctx, tenantId: string, id: string): OrderRow | undefined {
  return ctx.sql.prepare('SELECT id, tenant_id, customer_id, customer_name, total_cents, created_at, status FROM orders ' +
    'WHERE tenant_id = ? AND id = ?').get(tenantId, id) as OrderRow | undefined;
}
