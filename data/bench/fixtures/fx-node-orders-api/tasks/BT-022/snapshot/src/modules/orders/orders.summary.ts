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

  const rows = ctx.sql.prepare('SELECT sku, qty, unit_cents FROM order_items WHERE order_id = ? ORDER BY id').all(id) as
    { sku: string; qty: number; unit_cents: number }[];
  const items: SummaryLine[] = rows.map((r) => {
    const product = ctx.sql.prepare('SELECT name FROM products WHERE sku = ?').get(r.sku) as { name: string } | undefined;
    return { sku: r.sku, name: product?.name ?? r.sku, qty: r.qty, unit_cents: r.unit_cents, line_cents: r.qty * r.unit_cents };
  });

  const orders = ctx.sql.prepare('SELECT id FROM orders WHERE tenant_id = ? AND customer_id = ?').all(tenantId, order.customer_id) as
    { id: string }[];
  let spend = 0;
  for (const o of orders) {
    const s = ctx.sql.prepare('SELECT sum(qty * unit_cents) AS s FROM order_items WHERE order_id = ?').get(o.id) as { s: number | null };
    spend += s.s ?? 0;
  }

  return {
    order,
    items,
    totals: { item_count: items.reduce((n, i) => n + i.qty, 0), subtotal_cents: items.reduce((n, i) => n + i.line_cents, 0) },
    customer: { id: order.customer_id, lifetime_orders: orders.length, lifetime_spend_cents: spend },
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
