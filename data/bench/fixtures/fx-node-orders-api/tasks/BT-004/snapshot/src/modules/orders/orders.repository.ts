import type { Ctx } from '../../context.ts';

export interface OrderRow {
  id: string;
  tenant_id: string;
  customer_id: string;
  total_cents: number;
  created_at: string;
  status: string;
}

const COLS = 'id, tenant_id, customer_id, total_cents, created_at, status';

export function insertOrder(ctx: Ctx, o: OrderRow): OrderRow {
  ctx.sql.prepare(`INSERT INTO orders (${COLS}) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(o.id, o.tenant_id, o.customer_id, o.total_cents, o.created_at, o.status);
  return o;
}

export function getOrder(ctx: Ctx, tenantId: string, id: string): OrderRow | undefined {
  return ctx.sql.prepare(`SELECT ${COLS} FROM orders WHERE tenant_id = ? AND id = ?`).get(tenantId, id) as OrderRow | undefined;
}

export function listOrders(ctx: Ctx, tenantId: string, limit: number): OrderRow[] {
  return ctx.sql.prepare(`SELECT ${COLS} FROM orders WHERE tenant_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(tenantId, limit) as unknown as OrderRow[];
}
