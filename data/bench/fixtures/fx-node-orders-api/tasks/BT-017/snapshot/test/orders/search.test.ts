import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/sql/database.ts';
import { loadMigrations, migrateUp } from '../../src/sql/migrator.ts';
import { createContext } from '../../src/context.ts';
import { handle } from '../../src/app.ts';

async function setup() {
  const sql = openDatabase();
  migrateUp(sql, await loadMigrations());
  const ins = sql.prepare('INSERT INTO orders (id, tenant_id, customer_id, customer_name, total_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  ins.run('o1', 't1', 'c1', 'Alice Smith', 500, '2026-01-01T00:00:00Z');
  ins.run('o2', 't1', 'c2', 'Bob Jones', 300, '2026-01-02T00:00:00Z');
  ins.run('o3', 't1', 'c3', 'alice cooper', 900, '2026-01-03T00:00:00Z');
  ins.run('o4', 't2', 'c4', 'Alice Other Tenant', 100, '2026-01-04T00:00:00Z');
  return createContext(sql);
}
const ids = (r: { body: unknown }) => (r.body as { items: { id: string }[] }).items.map((o) => o.id);
const H = { 'x-tenant-id': 't1' };

test('search is tenant-scoped, case-insensitive and newest first by default', async () => {
  const ctx = await setup();
  const r = handle(ctx, { method: 'GET', url: '/v1/orders/search?q=alice', headers: H });
  assert.equal(r.status, 200);
  assert.deepEqual(ids(r), ['o3', 'o1']);
});

test('search sorts by total', async () => {
  const ctx = await setup();
  assert.deepEqual(ids(handle(ctx, { method: 'GET', url: '/v1/orders/search?q=&sort=total&dir=asc', headers: H })), ['o2', 'o1', 'o3']);
});

test('search requires a tenant', async () => {
  const ctx = await setup();
  assert.equal(handle(ctx, { method: 'GET', url: '/v1/orders/search?q=a' }).status, 401);
});
