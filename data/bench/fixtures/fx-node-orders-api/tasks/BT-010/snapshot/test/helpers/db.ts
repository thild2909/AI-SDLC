import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../src/sql/database.ts';
import { loadMigrations, migrateUp } from '../../src/sql/migrator.ts';
import { bindPool, createQueryable, type Queryable } from '../../src/db/pool.ts';

/** In-memory sqlite harness: a fresh, migrated database bound as the process pool. */
export async function freshDb(): Promise<{ db: DatabaseSync; q: Queryable }> {
  const db = openDatabase(':memory:');
  migrateUp(db, await loadMigrations());
  bindPool(db);
  return { db, q: createQueryable(db) };
}

export function seedCustomers(db: DatabaseSync, tenant = 't1'): void {
  const c = db.prepare('INSERT INTO customers (id, tenant_id, name, email) VALUES (?, ?, ?, ?)');
  c.run('cus_0001', tenant, 'Ada Lovelace', 'ada@example.com');
  c.run('cus_0002', tenant, 'Grace Hopper', 'grace@example.com');
  const i = db.prepare('INSERT INTO invoices (id, tenant_id, customer_id, amount_cents, currency, status, issued_on, paid_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  i.run('inv_00001', tenant, 'cus_0001', 1500, 'EUR', 'open', '2026-01-10', null);
  i.run('inv_00002', tenant, 'cus_0001', 2500, 'EUR', 'paid', '2026-01-05', '2026-01-20');
}
