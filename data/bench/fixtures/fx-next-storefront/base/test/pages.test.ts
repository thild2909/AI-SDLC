import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb } from '../lib/db/client.ts';
import { call } from './helpers.ts';

beforeEach(() => resetDb(':memory:'));

test('home page renders the product grid inside the root layout', async () => {
  const res = await call('/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<html lang="en">/);
  assert.match(html, /class="product-grid"/);
  assert.match(html, /href="\/globals.css"/);
});

test('category page lists only that category', async () => {
  const html = await (await call('/category/shoes')).text();
  assert.equal((html.match(/class="product-card"/g) ?? []).length, 5);
  assert.doesNotMatch(html, /Canvas Tote/);
});

test('unknown category and unknown path are 404', async () => {
  assert.equal((await call('/category/hats')).status, 404);
  assert.equal((await call('/nope')).status, 404);
  assert.equal((await call('/api/nope')).status, 404);
});

test('globals.css is served', async () => {
  const res = await call('/globals.css');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/css/);
});

test('GET /api/products?category=bags', async () => {
  const body = (await (await call('/api/products?category=bags')).json()) as { items: { id: string }[] };
  assert.deepEqual(body.items.map((p) => p.id), ['p_tote', 'p_pack']);
});
