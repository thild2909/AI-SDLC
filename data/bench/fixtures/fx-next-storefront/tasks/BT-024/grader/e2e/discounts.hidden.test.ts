/**
 * BT-024 hidden end-to-end check of the clarified discount semantics (hidden answers):
 * coupon codes entered at checkout, percentage or fixed, one code per order (a new code replaces the old one),
 * optional expiry and max redemptions, applied to the subtotal before shipping/tax, never below zero.
 * Integration points fixed by the task prompt: the existing `discount_codes` table, POST /api/cart/discount {code}
 * for the cart in the `cart` cookie, and [data-testid="order-total"] on /cart. No browser: drives the router.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, getDb } from '../../lib/db/client.ts';
import { handle } from '../../lib/router.ts';
import { parse, byAttr, text, squash } from '../lib/dom.ts';

function call(path: string, { method = 'GET', cookie, json }: { method?: string; cookie?: string; json?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  if (json !== undefined) headers['content-type'] = 'application/json';
  return handle(new Request(`http://grader.local${path}`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) }));
}

beforeEach(() => {
  resetDb(':memory:');
  const ins = getDb().prepare(`INSERT INTO discount_codes (code, percent_off, amount_off_cents, expires_at, max_redemptions, times_redeemed)
    VALUES (?, ?, ?, ?, ?, ?)`);
  ins.run('BF20', 20, null, '2099-12-31T23:59:59Z', 1000, 3);
  ins.run('TENOFF', null, 1000, null, null, 0);
  ins.run('OLD10', 10, null, '2020-01-01T00:00:00Z', null, 0);
  ins.run('GONE5', null, 500, null, 1, 1);
  ins.run('HUGE', null, 50000, null, null, 0);
});

/** A cart with 2 x Canvas Tote (50.00) → subtotal 100.00, shipping 5.00. */
async function cart(): Promise<string> {
  const res = await call('/api/cart', { method: 'POST', json: { productId: 'p_tote', qty: 2 } });
  assert.equal(res.status, 201);
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
  assert.match(cookie, /^cart=/);
  return cookie;
}

async function total(cookie: string): Promise<string> {
  const res = await call('/cart', { cookie });
  assert.equal(res.status, 200);
  const el = byAttr(parse(await res.text()), 'data-testid', 'order-total')[0];
  assert.ok(el, '/cart shows [data-testid="order-total"]');
  return squash(text(el));
}

async function apply(cookie: string, code: string): Promise<Response> {
  return call('/api/cart/discount', { method: 'POST', cookie, json: { code } });
}

async function rejected(res: Response, code: string): Promise<void> {
  assert.ok(res.status >= 400 && res.status < 500, `${code}: expected a 4xx rejection, got ${res.status}`);
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  assert.ok(typeof body?.error === 'string' && body.error.length > 0, `${code}: response must carry an error message for the inline error`);
}

test('baseline: 100.00 subtotal + 5.00 shipping = 105.00', async () => {
  assert.equal(await total(await cart()), '$105.00');
});

test('AC-2: BF20 (20 %) on 100.00 + 5.00 shipping → 85.00 before tax', async () => {
  const c = await cart();
  const res = await apply(c, 'BF20');
  assert.ok(res.status >= 200 && res.status < 300, `BF20 → ${res.status}`);
  assert.equal(await total(c), '$85.00');
});

test('AC-3: expired / exhausted / unknown codes → inline error, total unchanged', async () => {
  const c = await cart();
  for (const code of ['OLD10', 'GONE5', 'NOPE']) await rejected(await apply(c, code), code);
  assert.equal(await total(c), '$105.00');
  assert.ok((await apply(c, 'BF20')).ok);
  for (const code of ['OLD10', 'GONE5']) await rejected(await apply(c, code), code);
  assert.equal(await total(c), '$85.00', 'a rejected code must not remove or change the applied one');
});

test('AC-4: a second code replaces the first (no stacking)', async () => {
  const c = await cart();
  assert.ok((await apply(c, 'BF20')).ok);
  assert.ok((await apply(c, 'TENOFF')).ok);
  assert.equal(await total(c), '$95.00');
  assert.ok((await apply(c, 'BF20')).ok);
  assert.equal(await total(c), '$85.00');
});

test('a fixed discount larger than the subtotal never makes the order negative (shipping still due)', async () => {
  const c = await cart();
  assert.ok((await apply(c, 'HUGE')).ok);
  assert.equal(await total(c), '$5.00');
});

test('carts are independent', async () => {
  const a = await cart();
  const b = await cart();
  assert.ok((await apply(a, 'BF20')).ok);
  assert.equal(await total(b), '$105.00');
});
