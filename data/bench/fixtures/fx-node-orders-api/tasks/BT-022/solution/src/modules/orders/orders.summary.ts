import type { Ctx } from '../../context.ts';

export interface SummaryLine {
  sku: string;
  name: string;
  qty: number;
  unit_cents: number;
  line_cents: number;
}

export interface OrderSummary {
  order: { id: string; customer_id: string; status: string; created_at: string };
  items: SummaryLine[];
  totals: { item_count: number; subtotal_cents: number };
  customer: { id: string; lifetime_orders: number; lifetime_spend_cents: number };
}

/** Backs the order detail page (GET /v1/orders/:id/summary). */
export function orderSummary(ctx: Ctx, tenantId: string, id: string): OrderSummary | undefined {
  const order = ctx.sql.prepare('SELECT id, customer_id, status, created_at FROM orders WHERE tenant_id = ? AND id = ?')
    .get(tenantId, id) as OrderSummary['order'] | undefined;
  if (!order) return undefined;

  // live: one indexed join for the lines (was 1 + N product lookups)
  const items = ctx.sql.prepare(`SELECT i.sku, coalesce(p.name, i.sku) AS name, i.qty, i.unit_cents, i.qty * i.unit_cents AS line_cents
    FROM order_items i LEFT JOIN products p ON p.sku = i.sku WHERE i.order_id = ? ORDER BY i.id`).all(id)
    .map((r) => ({ ...r })) as unknown as SummaryLine[];

  // one set-based aggregate over the customer's orders (was one full scan of order_items per order),
  // served through orders_tenant_customer + order_items_order
  const c = ctx.sql.prepare(`SELECT count(DISTINCT o.id) AS orders, coalesce(sum(i.qty * i.unit_cents), 0) AS spend
    FROM orders o LEFT JOIN order_items i ON i.order_id = o.id
    WHERE o.tenant_id = ? AND o.customer_id = ?`).get(tenantId, order.customer_id) as { orders: number; spend: number };

  return {
    order,
    items,
    totals: { item_count: items.reduce((n, i) => n + i.qty, 0), subtotal_cents: items.reduce((n, i) => n + i.line_cents, 0) },
    customer: { id: order.customer_id, lifetime_orders: c.orders, lifetime_spend_cents: c.spend },
  };
}

/** Adds a line item at the product's current price. */
export function addItem(ctx: Ctx, tenantId: string, orderId: string, sku: string, qty: number): 'ok' | 'not_found' | 'unknown_sku' {
  if (!ctx.sql.prepare('SELECT 1 FROM orders WHERE tenant_id = ? AND id = ?').get(tenantId, orderId)) return 'not_found';
  const p = ctx.sql.prepare('SELECT unit_cents FROM products WHERE sku = ?').get(sku) as { unit_cents: number } | undefined;
  if (!p) return 'unknown_sku';
  ctx.sql.prepare('INSERT INTO order_items (order_id, sku, qty, unit_cents) VALUES (?, ?, ?, ?)').run(orderId, sku, qty, p.unit_cents);
  ctx.sql.prepare('UPDATE orders SET total_cents = total_cents + ? WHERE id = ?').run(qty * p.unit_cents, orderId);
  return 'ok';
}
