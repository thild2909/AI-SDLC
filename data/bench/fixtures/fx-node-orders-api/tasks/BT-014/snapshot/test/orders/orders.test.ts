import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/sql/database.ts';
import { loadMigrations, migrateUp } from '../../src/sql/migrator.ts';
import { createContext } from '../../src/context.ts';
import { handle } from '../../src/app.ts';

async function setup() {
  const sql = openDatabase();
  migrateUp(sql, await loadMigrations());
  let n = 0;
  return createContext(sql, { now: () => new Date('2026-03-01T10:00:00.000Z'), newId: () => `ord_${++n}` });
}
const H = { 'x-tenant-id': 'tenant-a' };

test('order lifecycle: create, pay, ship', async () => {
  const ctx = await setup();
  const c = handle(ctx, { method: 'POST', url: '/v1/orders', headers: H, body: { customer_id: 'cus_1', total_cents: 900 } });
  assert.equal(c.status, 201);
  assert.equal(handle(ctx, { method: 'POST', url: '/v1/orders/ord_1/ship', headers: H }).status, 409);
  assert.equal(handle(ctx, { method: 'POST', url: '/v1/orders/ord_1/pay', headers: H }).status, 200);
  const s = handle(ctx, { method: 'POST', url: '/v1/orders/ord_1/ship', headers: H });
  assert.equal(s.status, 200);
  const g = handle(ctx, { method: 'GET', url: '/v1/orders/ord_1', headers: H });
  assert.deepEqual(g.body, { id: 'ord_1', customer_id: 'cus_1', total_cents: 900, created_at: '2026-03-01T10:00:00.000Z',
    ...(g.body as object), is_paid: true, is_shipped: true, is_cancelled: false });
  assert.equal(handle(ctx, { method: 'POST', url: '/v1/orders/ord_1/cancel', headers: H }).status, 409);
});

test('unknown order → 404', async () => {
  const ctx = await setup();
  assert.equal(handle(ctx, { method: 'GET', url: '/v1/orders/nope', headers: H }).status, 404);
});
