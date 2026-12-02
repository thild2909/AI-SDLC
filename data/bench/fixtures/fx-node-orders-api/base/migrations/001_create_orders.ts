import type { DatabaseSync } from 'node:sqlite';

export function up(db: DatabaseSync): void {
  db.exec(`CREATE TABLE orders (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    customer_id TEXT NOT NULL,
    customer_name TEXT NOT NULL DEFAULT '',
    total_cents INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
  )`);
  db.exec('CREATE INDEX orders_tenant_created ON orders (tenant_id, created_at)');
}

export function down(db: DatabaseSync): void {
  db.exec('DROP TABLE orders');
}
