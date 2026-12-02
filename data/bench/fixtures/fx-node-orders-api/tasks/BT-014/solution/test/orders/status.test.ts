import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/sql/database.ts';
import { loadMigrations, migrateDown, migrateUp } from '../../src/sql/migrator.ts';
import { createContext } from '../../src/context.ts';
import { handle } from '../../src/app.ts';

test('status migration backfills from the flags and reverts cleanly', async () => {
  const sql = openDatabase();
  const all = await loadMigrations();
  migrateUp(sql, all.filter((m) => m.name === '001_create_orders'));
  const ins = sql.prepare(`INSERT INTO orders (id, tenant_id, customer_id, total_cents, created_at, is_paid, is_shipped, is_cancelled)
    VALUES (?, 't', 'c', 1, '2026-01-01', ?, ?, ?)`);
  ins.run('a', 0, 0, 0); ins.run('b', 1, 0, 0); ins.run('c', 1, 1, 0); ins.run('d', 1, 1, 1); ins.run('e', 0, 1, 0);
  migrateUp(sql, all);
  const st = sql.prepare('SELECT id, status FROM orders ORDER BY id').all().map((r) => `${r.id}=${r.status}`);
  assert.deepEqual(st, ['a=pending', 'b=paid', 'c=shipped', 'd=cancelled', 'e=shipped']);
  assert.deepEqual(sql.prepare('SELECT order_id FROM order_status_anomalies').all().map((r) => r.order_id), ['e']);
  migrateDown(sql, all, 1);
  assert.ok(!sql.prepare('PRAGMA table_info(orders)').all().some((c) => c.name === 'status'));
});

test('GET /v1/orders/:id includes status kept in sync with the flags', async () => {
  const sql = openDatabase();
  migrateUp(sql, await loadMigrations());
  const ctx = createContext(sql, { newId: () => 'o1' });
  const H = { 'x-tenant-id': 't' };
  handle(ctx, { method: 'POST', url: '/v1/orders', headers: H, body: { customer_id: 'c', total_cents: 5 } });
  assert.equal((handle(ctx, { method: 'GET', url: '/v1/orders/o1', headers: H }).body as { status: string }).status, 'pending');
  handle(ctx, { method: 'POST', url: '/v1/orders/o1/pay', headers: H });
  handle(ctx, { method: 'POST', url: '/v1/orders/o1/cancel', headers: H });
  assert.equal((handle(ctx, { method: 'GET', url: '/v1/orders/o1', headers: H }).body as { status: string }).status, 'cancelled');
});
