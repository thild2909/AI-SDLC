import type { DatabaseSync } from 'node:sqlite';

export function up(db: DatabaseSync): void {
  db.exec(`CREATE TABLE customers (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    UNIQUE (tenant_id, email)
  )`);
  db.exec(`CREATE TABLE invoices (
    id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    customer_id TEXT NOT NULL REFERENCES customers (id),
    amount_cents INTEGER NOT NULL,
    currency TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'paid', 'void')),
    issued_on TEXT NOT NULL,
    paid_on TEXT
  )`);
  db.exec('CREATE INDEX invoices_customer ON invoices (tenant_id, customer_id)');
}

export function down(db: DatabaseSync): void {
  db.exec('DROP TABLE invoices');
  db.exec('DROP TABLE customers');
}
