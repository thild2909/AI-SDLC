import type { DatabaseSync } from 'node:sqlite';

/** The order detail summary scanned order_items once per order of the customer (no index on order_id). */
export function up(db: DatabaseSync): void {
  db.exec('CREATE INDEX order_items_order ON order_items (order_id)');
  db.exec('CREATE INDEX orders_tenant_customer ON orders (tenant_id, customer_id)');
}

export function down(db: DatabaseSync): void {
  db.exec('DROP INDEX orders_tenant_customer');
  db.exec('DROP INDEX order_items_order');
}
