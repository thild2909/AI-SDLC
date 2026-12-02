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

const T = { 'x-tenant-id': 'tenant-a' };

test('POST /v1/orders creates an order', async () => {
  const ctx = await setup();
  const r = await handle(ctx, { method: 'POST', url: '/v1/orders', headers: T, body: { customer_id: 'cus_1', total_cents: 1200 } });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body, { id: 'ord_1', tenant_id: 'tenant-a', customer_id: 'cus_1', total_cents: 1200,
    created_at: '2026-03-01T10:00:00.000Z', status: 'pending' });
  const g = await handle(ctx, { method: 'GET', url: '/v1/orders/ord_1', headers: T });
  assert.equal(g.status, 200);
});

test('POST /v1/orders validates the body', async () => {
  const ctx = await setup();
  const r = await handle(ctx, { method: 'POST', url: '/v1/orders', headers: T, body: { customer_id: 'cus_1' } });
  assert.equal(r.status, 400);
});

test('x-tenant-id is required and scopes reads', async () => {
  const ctx = await setup();
  assert.equal((await handle(ctx, { method: 'GET', url: '/v1/orders' })).status, 401);
  await handle(ctx, { method: 'POST', url: '/v1/orders', headers: T, body: { customer_id: 'cus_1', total_cents: 5 } });
  const other = await handle(ctx, { method: 'GET', url: '/v1/orders/ord_1', headers: { 'x-tenant-id': 'tenant-b' } });
  assert.equal(other.status, 404);
});
