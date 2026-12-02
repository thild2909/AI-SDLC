import type { Ctx } from '../../context.ts';

export type OrderStatus = 'pending' | 'paid' | 'shipped' | 'cancelled';

/** Derives status from the legacy flags (kept in sync until the flags are dropped). */
const STATUS_EXPR =
  "CASE WHEN is_cancelled = 1 THEN 'cancelled' WHEN is_shipped = 1 THEN 'shipped' WHEN is_paid = 1 THEN 'paid' ELSE 'pending' END";

interface OrderRow {
  id: string;
  tenant_id: string;
  customer_id: string;
  total_cents: number;
  created_at: string;
  is_paid: number;
  is_shipped: number;
  is_cancelled: number;
  status: OrderStatus;
}

export interface Order {
  id: string;
  customer_id: string;
  total_cents: number;
  created_at: string;
  is_paid: boolean;
  is_shipped: boolean;
  is_cancelled: boolean;
  status: OrderStatus;
}

const COLS = 'id, tenant_id, customer_id, total_cents, created_at, is_paid, is_shipped, is_cancelled, status';

const toOrder = (r: OrderRow): Order => ({
  id: r.id,
  customer_id: r.customer_id,
  total_cents: r.total_cents,
  created_at: r.created_at,
  is_paid: r.is_paid === 1,
  is_shipped: r.is_shipped === 1,
  is_cancelled: r.is_cancelled === 1,
  status: r.status,
});

export function getOrder(ctx: Ctx, tenantId: string, id: string): Order | undefined {
  const r = ctx.sql.prepare(`SELECT ${COLS} FROM orders WHERE tenant_id = ? AND id = ?`).get(tenantId, id) as OrderRow | undefined;
  return r && toOrder(r);
}

export function createOrder(ctx: Ctx, tenantId: string, customerId: string, totalCents: number): Order {
  const id = ctx.newId();
  ctx.sql.prepare("INSERT INTO orders (id, tenant_id, customer_id, total_cents, created_at, status) VALUES (?, ?, ?, ?, ?, 'pending')")
    .run(id, tenantId, customerId, totalCents, ctx.now().toISOString());
  return getOrder(ctx, tenantId, id) as Order;
}

export type Transition = 'pay' | 'ship' | 'cancel';

/** Applies a lifecycle transition; returns the updated order, 'not_found' or 'conflict' (illegal transition). */
export function transition(ctx: Ctx, tenantId: string, id: string, t: Transition): Order | 'not_found' | 'conflict' {
  const o = getOrder(ctx, tenantId, id);
  if (!o) return 'not_found';
  if (t === 'pay') {
    if (o.is_cancelled) return 'conflict';
    setFlag(ctx, tenantId, id, 'is_paid');
  } else if (t === 'ship') {
    if (o.is_cancelled || !o.is_paid) return 'conflict';
    setFlag(ctx, tenantId, id, 'is_shipped');
  } else {
    if (o.is_shipped) return 'conflict';
    setFlag(ctx, tenantId, id, 'is_cancelled');
  }
  return getOrder(ctx, tenantId, id) as Order;
}

/** Sets a legacy flag and recomputes status from the flags in the same transaction. */
function setFlag(ctx: Ctx, tenantId: string, id: string, flag: 'is_paid' | 'is_shipped' | 'is_cancelled'): void {
  ctx.sql.exec('BEGIN');
  try {
    ctx.sql.prepare(`UPDATE orders SET ${flag} = 1 WHERE tenant_id = ? AND id = ?`).run(tenantId, id);
    ctx.sql.prepare(`UPDATE orders SET status = ${STATUS_EXPR} WHERE tenant_id = ? AND id = ?`).run(tenantId, id);
    ctx.sql.exec('COMMIT');
  } catch (e) {
    ctx.sql.exec('ROLLBACK');
    throw e;
  }
}
