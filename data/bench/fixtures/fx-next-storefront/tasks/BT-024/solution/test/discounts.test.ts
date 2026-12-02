import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, getDb } from '../lib/db/client.ts';
import { call, cookieFrom } from './helpers.ts';

beforeEach(() => {
  resetDb(':memory:');
  const ins = getDb().prepare('INSERT INTO discount_codes (code, percent_off, amount_off_cents, expires_at, max_redemptions, times_redeemed) VALUES (?, ?, ?, ?, ?, ?)');
  ins.run('BF20', 20, null, null, null, 0);
  ins.run('FIVE', null, 500, null, null, 0);
  ins.run('OLD', 10, null, '2020-01-01T00:00:00Z', null, 0);
  ins.run('USED', 10, null, null, 1, 1);
});

async function cartWithTotes(): Promise<string> {
  return cookieFrom(await call('/api/cart', { method: 'POST', json: { productId: 'p_tote', qty: 2 } }));
}
const total = async (cookie: string) => (await (await call('/cart', { cookie })).text()).match(/data-testid="order-total">([^<]+)</)?.[1];

test('a percentage code discounts the subtotal before shipping', async () => {
  const cookie = await cartWithTotes();
  assert.equal((await call('/api/cart/discount', { method: 'POST', cookie, json: { code: 'BF20' } })).status, 200);
  assert.equal(await total(cookie), '$85.00');
});

test('expired and exhausted codes are rejected and leave the total unchanged', async () => {
  const cookie = await cartWithTotes();
  for (const code of ['OLD', 'USED', 'NOPE']) {
    const res = await call('/api/cart/discount', { method: 'POST', cookie, json: { code } });
    assert.equal(res.status, 422);
    assert.ok(((await res.json()) as { error: string }).error);
  }
  assert.equal(await total(cookie), '$105.00');
});

test('a second code replaces the first', async () => {
  const cookie = await cartWithTotes();
  await call('/api/cart/discount', { method: 'POST', cookie, json: { code: 'BF20' } });
  await call('/api/cart/discount', { method: 'POST', cookie, json: { code: 'FIVE' } });
  assert.equal(await total(cookie), '$100.00');
});

test('the inline form shows the error on the cart page', async () => {
  const cookie = await cartWithTotes();
  const res = await call('/api/cart/discount', { method: 'POST', cookie, form: { code: 'OLD' } });
  assert.equal(res.status, 303);
  const html = await (await call(res.headers.get('location') as string, { cookie })).text();
  assert.match(html, /data-testid="discount-error">This discount code has expired/);
});
