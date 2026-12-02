import type { DatabaseSync } from 'node:sqlite';

export function up(db: DatabaseSync): void {
  db.exec(`CREATE TABLE products (
    sku TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    unit_cents INTEGER NOT NULL
  )`);
  db.exec(`CREATE TABLE order_items (
    id INTEGER PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES orders (id),
    sku TEXT NOT NULL REFERENCES products (sku),
    qty INTEGER NOT NULL CHECK (qty > 0),
    unit_cents INTEGER NOT NULL
  )`);
}

export function down(db: DatabaseSync): void {
  db.exec('DROP TABLE order_items');
  db.exec('DROP TABLE products');
}
