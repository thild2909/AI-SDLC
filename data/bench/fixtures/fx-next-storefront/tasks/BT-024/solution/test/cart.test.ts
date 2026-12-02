import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb } from '../lib/db/client.ts';
import { computeTotals } from '../lib/cart/totals.ts';
import { call, cookieFrom } from './helpers.ts';

beforeEach(() => resetDb(':memory:'));

test('computeTotals adds flat shipping to a non-empty cart', () => {
  assert.deepEqual(computeTotals([]), { subtotal_cents: 0, discount_cents: 0, discount_code: null, shipping_cents: 0, total_cents: 0 });
  assert.deepEqual(
    computeTotals([{ product_id: 'p', name: 'P', unit_cents: 5000, qty: 2 }]),
    { subtotal_cents: 10000, discount_cents: 0, discount_code: null, shipping_cents: 500, total_cents: 10500 },
  );
});

test('POST /api/cart creates a cart cookie and the cart page shows the totals', async () => {
  const res = await call('/api/cart', { method: 'POST', json: { productId: 'p_tote', qty: 2 } });
  assert.equal(res.status, 201);
  const cookie = cookieFrom(res);
  assert.match(cookie, /^cart=/);
  const html = await (await call('/cart', { cookie })).text();
  assert.match(html, /data-testid="order-total">\$105\.00</);
  assert.match(html, /data-testid="cart-count">2</);
});

test('POST /api/cart rejects unknown products', async () => {
  assert.equal((await call('/api/cart', { method: 'POST', json: { productId: 'nope' } })).status, 404);
});
