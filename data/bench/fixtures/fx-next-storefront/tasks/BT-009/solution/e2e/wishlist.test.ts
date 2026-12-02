import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb } from '../lib/db/client.ts';
import { toggleWishlist, type WishlistToggleState } from '../lib/wishlist/toggle.ts';
import { Browser } from './helpers.ts';

beforeEach(() => resetDb(':memory:'));

test('signed-in user hearts a product, reloads /wishlist and sees it with a badge of 1', async () => {
  const b = new Browser().signIn('u_alice');
  assert.equal((await b.fetch('/api/wishlist', { method: 'POST', json: { productId: 'p_court' } })).status, 201);
  const html = await (await b.fetch('/wishlist')).text();
  assert.match(html, /Court Classic Sneaker/);
  assert.match(html, /data-testid="wishlist-count">1</);
  const cat = await (await b.fetch('/category/shoes')).text();
  assert.match(cat, /aria-pressed="true" aria-label="Remove Court Classic Sneaker from wishlist"/);
  assert.match(cat, /aria-pressed="false" aria-label="Add Suede Penny Loafer to wishlist"/);
});

test('removing an item empties the wishlist', async () => {
  const b = new Browser().signIn('u_alice');
  await b.fetch('/api/wishlist', { method: 'POST', json: { productId: 'p_court' } });
  assert.equal((await b.fetch('/api/wishlist?productId=p_court', { method: 'DELETE' })).status, 200);
  assert.deepEqual(((await (await b.fetch('/api/wishlist')).json()) as { items: unknown[] }).items, []);
});

test('anonymous requests get 401 and unknown products 404', async () => {
  const anon = new Browser();
  assert.equal((await anon.fetch('/api/wishlist')).status, 401);
  const b = new Browser().signIn('u_bob');
  assert.equal((await b.fetch('/api/wishlist', { method: 'POST', json: { productId: 'nope' } })).status, 404);
});

test('toggle rolls back and reports an error when the API fails', async () => {
  const seen: WishlistToggleState[] = [];
  const final = await toggleWishlist({ productId: 'p_court', pressed: false, error: null }, {
    fetch: async () => new Response('boom', { status: 500 }),
    onChange: (s) => seen.push(s),
  });
  assert.deepEqual(seen.map((s) => s.pressed), [true, false]);
  assert.equal(final.pressed, false);
  assert.ok(final.error);
});
