import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, seedOrders } from '../../src/db.ts';
import { handle } from '../../src/app.ts';

test('GET /v1/orders returns newest first', () => {
  const db = createDb(seedOrders(5));
  const r = handle(db, { method: 'GET', url: '/v1/orders?limit=3' });
  assert.equal(r.status, 200);
  const page = r.body as { items: { id: string }[]; next_cursor: string | null };
  assert.deepEqual(page.items.map((o) => o.id), ['ord_0005', 'ord_0004', 'ord_0003']);
  assert.ok(page.next_cursor);
});

test('GET /v1/orders/:id', () => {
  const db = createDb(seedOrders(2));
  assert.equal(handle(db, { method: 'GET', url: '/v1/orders/ord_0002' }).status, 200);
  assert.equal(handle(db, { method: 'GET', url: '/v1/orders/nope' }).status, 404);
});
