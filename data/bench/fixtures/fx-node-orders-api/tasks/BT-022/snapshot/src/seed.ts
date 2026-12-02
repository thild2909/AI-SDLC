import type { DatabaseSync } from 'node:sqlite';

export interface SeedOptions {
  tenant?: string;
  /** total orders */
  orders?: number;
  itemsPerOrder?: number;
  products?: number;
  /** how many of the orders belong to the key account `cus_big` (the order detail page users complain about) */
  bigCustomerOrders?: number;
}

/** Deterministic demo dataset (also used by the load / latency tests). Order ids: ord_000001.. */
export function seedDemo(sql: DatabaseSync, opts: SeedOptions = {}): void {
  const { tenant = 't1', orders = 4000, itemsPerOrder = 10, products = 500, bigCustomerOrders = 1000 } = opts;
  const p = sql.prepare('INSERT INTO products (sku, name, unit_cents) VALUES (?, ?, ?)');
  const o = sql.prepare('INSERT INTO orders (id, tenant_id, customer_id, customer_name, total_cents, created_at, status) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const it = sql.prepare('INSERT INTO order_items (order_id, sku, qty, unit_cents) VALUES (?, ?, ?, ?)');
  sql.exec('BEGIN');
  try {
    for (let i = 1; i <= products; i++) p.run(`sku_${i}`, `Product ${i}`, 100 + ((i * 37) % 900));
    for (let i = 1; i <= orders; i++) {
      const id = `ord_${String(i).padStart(6, '0')}`;
      const big = i % Math.max(1, Math.floor(orders / bigCustomerOrders)) === 0 && i / Math.floor(orders / bigCustomerOrders) <= bigCustomerOrders;
      const customer = big ? 'cus_big' : `cus_${(i % 300) + 1}`;
      let total = 0;
      const lines: [string, number, number][] = [];
      for (let k = 0; k < itemsPerOrder; k++) {
        const n = ((i * 31 + k * 17) % products) + 1;
        const unit = 100 + ((n * 37) % 900);
        const qty = 1 + ((i + k) % 3);
        lines.push([`sku_${n}`, qty, unit]);
        total += qty * unit;
      }
      o.run(id, tenant, customer, big ? 'Big Account Ltd' : `Customer ${customer}`, total,
        new Date(Date.UTC(2025, 0, 1) + i * 600_000).toISOString(), 'paid');
      for (const [sku, qty, unit] of lines) it.run(id, sku, qty, unit);
    }
    sql.exec('COMMIT');
  } catch (e) {
    sql.exec('ROLLBACK');
    throw e;
  }
}
