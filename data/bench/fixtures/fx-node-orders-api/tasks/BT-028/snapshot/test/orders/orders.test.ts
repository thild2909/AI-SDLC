import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, seedOrders } from '../../src/db.ts';
import { createState, handle } from '../../src/app.ts';

const H = { 'x-tenant-id': 't1' };

test('GET /v1/orders returns newest first with string totals', () => {
  const s = createState(createDb(seedOrders(5)));
  const r = handle(s, { method: 'GET', url: '/v1/orders?limit=3', headers: H });
  assert.equal(r.status, 200);
  const page = r.body as { items: { id: string; total: string }[]; next_cursor: string | null };
  assert.deepEqual(page.items.map((o) => o.id), ['ord_0005', 'ord_0004', 'ord_0003']);
  assert.equal(page.items[0].total, '10.65');
  assert.ok(page.next_cursor);
});

test('GET /v1/orders/:id and cancel', () => {
  const s = createState(createDb(seedOrders(2)));
  assert.equal(handle(s, { method: 'GET', url: '/v1/orders/ord_0002', headers: H }).status, 200);
  assert.equal(handle(s, { method: 'GET', url: '/v1/orders/nope', headers: H }).status, 404);
  assert.equal(handle(s, { method: 'POST', url: '/v1/orders/ord_0002/cancel', headers: H }).status, 200);
  assert.equal(handle(s, { method: 'POST', url: '/v1/orders/ord_0002/cancel', headers: H }).status, 409);
});

test('x-tenant-id is required; requests are rate limited per tenant', () => {
  let t = 0;
  const s = createState(createDb(seedOrders(1)), { now: () => t, limit: 2, windowMs: 1000 });
  assert.equal(handle(s, { method: 'GET', url: '/v1/orders' }).status, 401);
  assert.equal(handle(s, { method: 'GET', url: '/v1/orders', headers: H }).status, 200);
  assert.equal(handle(s, { method: 'GET', url: '/v1/orders', headers: H }).status, 200);
  const r = handle(s, { method: 'GET', url: '/v1/orders', headers: H });
  assert.equal(r.status, 429);
  assert.equal(r.headers['retry-after'], '1');
  t = 1000;
  assert.equal(handle(s, { method: 'GET', url: '/v1/orders', headers: H }).status, 200);
});
