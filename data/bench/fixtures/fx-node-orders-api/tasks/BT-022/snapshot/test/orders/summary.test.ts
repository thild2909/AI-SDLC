import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/sql/database.ts';
import { loadMigrations, migrateUp } from '../../src/sql/migrator.ts';
import { createContext } from '../../src/context.ts';
import { seedDemo } from '../../src/seed.ts';
import { handle } from '../../src/app.ts';

async function setup() {
  const sql = openDatabase();
  migrateUp(sql, await loadMigrations());
  seedDemo(sql, { orders: 40, itemsPerOrder: 3, products: 20, bigCustomerOrders: 10 });
  return createContext(sql);
}
const H = { 'x-tenant-id': 't1' };

test('GET /v1/orders/:id/summary returns items, totals and customer stats', async () => {
  const ctx = await setup();
  const r = handle(ctx, { method: 'GET', url: '/v1/orders/ord_000004/summary', headers: H });
  assert.equal(r.status, 200);
  const s = r.body as { order: { customer_id: string }; items: { line_cents: number }[]; totals: { subtotal_cents: number }; customer: { lifetime_orders: number } };
  assert.equal(s.order.customer_id, 'cus_big');
  assert.equal(s.items.length, 3);
  assert.equal(s.totals.subtotal_cents, s.items.reduce((n, i) => n + i.line_cents, 0));
  assert.equal(s.customer.lifetime_orders, 10);
});

test('POST /v1/orders/:id/items adds a line', async () => {
  const ctx = await setup();
  assert.equal(handle(ctx, { method: 'POST', url: '/v1/orders/ord_000001/items', headers: H, body: { sku: 'sku_3', qty: 2 } }).status, 201);
  const s = handle(ctx, { method: 'GET', url: '/v1/orders/ord_000001/summary', headers: H }).body as { items: unknown[] };
  assert.equal(s.items.length, 4);
  assert.equal(handle(ctx, { method: 'POST', url: '/v1/orders/ord_000001/items', headers: H, body: { sku: 'nope', qty: 1 } }).status, 422);
});

test('unknown order → 404', async () => {
  const ctx = await setup();
  assert.equal(handle(ctx, { method: 'GET', url: '/v1/orders/nope/summary', headers: H }).status, 404);
});
