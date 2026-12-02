/**
 * BT-009 hidden end-to-end check (no browser: drives the app's router with web Requests + cookies, like the
 * Playwright spec would drive pages). Data lives in a temporary node:sqlite FILE so persistence across a
 * "server restart" (resetDb on the same file) is real.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resetDb, getDb } from '../../lib/db/client.ts';
import { createSession } from '../../lib/auth/session.ts';
import { handle } from '../../lib/router.ts';
import { parse, all, byAttr, byClass, text, squash, type El } from '../lib/dom.ts';

let dir: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'bt009-'));
  resetDb(join(dir, 'store.db'));
});
after(() => {
  try { getDb().close(); } catch { /* already closed */ }
  rmSync(dir, { recursive: true, force: true });
});

function call(path: string, { method = 'GET', sid, json }: { method?: string; sid?: string; json?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (sid) headers.cookie = `sid=${sid}`;
  if (json !== undefined) headers['content-type'] = 'application/json';
  return handle(new Request(`http://grader.local${path}`, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) }));
}

async function ids(sid: string): Promise<string[]> {
  const res = await call('/api/wishlist', { sid });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { items: { productId: string }[] };
  return body.items.map((i) => i.productId).sort();
}

async function page(path: string, sid?: string): Promise<El> {
  const res = await call(path, { sid });
  assert.equal(res.status, 200, `${path} → ${res.status}`);
  return parse(await res.text());
}

function heart(doc: El, productId: string): El {
  const card = all(doc, (e) => e.attrs['data-product-id'] === productId && e.tag !== 'button')[0];
  assert.ok(card, `card ${productId}`);
  const btn = all(card, (e) => e.tag === 'button' && 'aria-pressed' in e.attrs)[0];
  assert.ok(btn, `${productId}: heart toggle button with aria-pressed`);
  return btn;
}
const nameOf = (b: El) => squash(b.attrs['aria-label'] ?? text(b));

test('AC-4: GET / POST / DELETE /api/wishlist without a session → 401', async () => {
  assert.equal((await call('/api/wishlist')).status, 401);
  assert.equal((await call('/api/wishlist', { method: 'POST', json: { productId: 'p_court' } })).status, 401);
  assert.equal((await call('/api/wishlist?productId=p_court', { method: 'DELETE' })).status, 401);
  assert.equal((await call('/api/wishlist', { sid: 'forged-session-id' })).status, 401);
});

test('unknown productId → 404 (a known one is accepted)', async () => {
  const sid = createSession('u_bob');
  const ok = await call('/api/wishlist', { method: 'POST', sid, json: { productId: 'p_pack' } });
  assert.ok(ok.status === 200 || ok.status === 201, `POST known product → ${ok.status}`);
  assert.ok((await call('/api/wishlist?productId=p_pack', { method: 'DELETE', sid })).status < 300);
  assert.equal((await call('/api/wishlist', { method: 'POST', sid, json: { productId: 'p_nope' } })).status, 404);
});

test('schema: wishlist_items(user_id, product_id, created_at) with unique(user_id, product_id)', () => {
  const cols = (getDb().prepare('PRAGMA table_info(wishlist_items)').all() as { name: string }[]).map((c) => c.name);
  for (const c of ['user_id', 'product_id', 'created_at']) assert.ok(cols.includes(c), `column ${c}`);
  const ins = getDb().prepare('INSERT INTO wishlist_items (user_id, product_id, created_at) VALUES (?, ?, ?)');
  ins.run('u_bob', 'p_pack', '2026-01-01T00:00:00Z');
  assert.throws(() => ins.run('u_bob', 'p_pack', '2026-01-02T00:00:00Z'), /UNIQUE|constraint/i);
  getDb().prepare("DELETE FROM wishlist_items WHERE user_id = 'u_bob'").run();
});

test('AC-1 + AC-3: heart on a card, reload /wishlist → listed, header badge 1, aria-pressed + names', async () => {
  const sid = createSession('u_alice');
  let cat = await page('/category/shoes', sid);
  let btn = heart(cat, 'p_loafer');
  assert.equal(btn.attrs['aria-pressed'], 'false');
  assert.equal(nameOf(btn), 'Add Suede Penny Loafer to wishlist');

  const res = await call('/api/wishlist', { method: 'POST', sid, json: { productId: 'p_loafer' } });
  assert.ok(res.status === 200 || res.status === 201, `POST → ${res.status}`);
  const again = await call('/api/wishlist', { method: 'POST', sid, json: { productId: 'p_loafer' } });
  assert.ok(again.status < 300, `repeated POST must be idempotent, got ${again.status}`);
  assert.deepEqual(await ids(sid), ['p_loafer']);

  const wl = await page('/wishlist', sid);
  const grid = byClass(wl, 'product-grid')[0];
  assert.ok(grid, '/wishlist uses the ProductGrid');
  assert.match(squash(text(grid)), /Suede Penny Loafer/);
  assert.doesNotMatch(squash(text(grid)), /Court Classic Sneaker/);
  const badge = byAttr(wl, 'data-testid', 'wishlist-count')[0];
  assert.ok(badge, 'header badge [data-testid="wishlist-count"]');
  assert.equal(squash(text(badge)), '1');

  cat = await page('/category/shoes', sid);
  btn = heart(cat, 'p_loafer');
  assert.equal(btn.attrs['aria-pressed'], 'true');
  assert.equal(nameOf(btn), 'Remove Suede Penny Loafer from wishlist');
  assert.equal(heart(cat, 'p_court').attrs['aria-pressed'], 'false');
});

test('wishlists are per user and persist across a restart (same database file)', async () => {
  const alice = createSession('u_alice');
  const bob = createSession('u_bob');
  await call('/api/wishlist', { method: 'POST', sid: alice, json: { productId: 'p_tote' } });
  assert.deepEqual(await ids(bob), []);
  resetDb(); // close + reopen the same file
  assert.deepEqual(await ids(alice), ['p_loafer', 'p_tote']);
  const badge = byAttr(await page('/', alice), 'data-testid', 'wishlist-count')[0];
  assert.equal(squash(text(badge)), '2');
});

test('DELETE ?productId= removes the item', async () => {
  const sid = createSession('u_alice');
  const res = await call('/api/wishlist?productId=p_tote', { method: 'DELETE', sid });
  assert.ok(res.status === 200 || res.status === 204, `DELETE → ${res.status}`);
  assert.deepEqual(await ids(sid), ['p_loafer']);
});

interface ToggleState { productId: string; pressed: boolean; error: string | null }

test('AC-2: optimistic toggle rolls back with an inline error when POST fails with 500', async () => {
  const { toggleWishlist } = (await import('../../lib/wishlist/toggle.ts')) as {
    toggleWishlist: (s: ToggleState, d: { fetch: (u: string, i?: RequestInit) => Promise<Response>; onChange: (s: ToggleState) => void }) => Promise<ToggleState>;
  };
  const calls: { url: string; method: string }[] = [];
  const seen: ToggleState[] = [];
  const final = await toggleWishlist({ productId: 'p_court', pressed: false, error: null }, {
    fetch: async (url, init) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET' });
      return new Response(JSON.stringify({ error: 'boom' }), { status: 500 });
    },
    onChange: (s) => seen.push({ ...s }),
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.match(calls[0].url, /\/api\/wishlist/);
  assert.ok(seen.length >= 2, 'onChange: optimistic state, then the rolled-back state');
  assert.equal(seen[0].pressed, true, 'optimistic update first');
  assert.equal(seen[seen.length - 1].pressed, false, 'rolled back');
  assert.equal(final.pressed, false);
  assert.ok(typeof final.error === 'string' && final.error.length > 0, 'inline error message');

  const ok = await toggleWishlist({ productId: 'p_court', pressed: true, error: 'old' }, {
    fetch: async (url, init) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET' });
      return new Response(null, { status: 204 });
    },
    onChange: () => {},
  });
  assert.equal(calls[1].method, 'DELETE');
  assert.match(calls[1].url, /productId=p_court/);
  assert.equal(ok.pressed, false);
  assert.equal(ok.error, null);
});
