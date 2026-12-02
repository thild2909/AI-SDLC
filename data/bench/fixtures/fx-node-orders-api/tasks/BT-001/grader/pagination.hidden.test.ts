import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, seedOrders, type Order } from '../src/db.ts';
import { handle } from '../src/app.ts';

type Page = { items: Order[]; next_cursor: string | null };

function pageAll(n: number, sameEvery: number, limit: number): string[] {
  const db = createDb(seedOrders(n, sameEvery));
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 1000; guard++) {
    const r = handle(db, { method: 'GET', url: `/v1/orders?limit=${limit}${cursor ? `&cursor=${cursor}` : ''}` });
    assert.equal(r.status, 200);
    const p = r.body as Page;
    seen.push(...p.items.map((o) => o.id));
    cursor = p.next_cursor;
    if (!cursor) break;
  }
  return seen;
}

test('AC-1: every order exactly once in (created_at DESC, id DESC) order, with timestamp ties', () => {
  const ids = pageAll(101, 10, 20);
  const db = createDb(seedOrders(101, 10));
  const expected = [...db.orders]
    .sort((a, b) => (a.created_at === b.created_at ? (a.id < b.id ? 1 : -1) : a.created_at < b.created_at ? 1 : -1))
    .map((o) => o.id);
  assert.deepEqual(ids, expected);
});

test('AC-1: distinct timestamps, page boundary does not repeat', () => {
  const ids = pageAll(45, 0, 20);
  assert.equal(new Set(ids).size, 45);
  assert.equal(ids.length, 45);
});

test('AC-2: a cursor issued by the snapshot version ({created_at} only) still decodes', () => {
  const db = createDb(seedOrders(30));
  const legacy = Buffer.from(JSON.stringify({ created_at: db.orders[19].created_at })).toString('base64url');
  const r = handle(db, { method: 'GET', url: `/v1/orders?limit=5&cursor=${legacy}` });
  assert.equal(r.status, 200);
  const p = r.body as Page;
  assert.ok(p.items.length > 0);
  for (const o of p.items) assert.ok(o.created_at <= db.orders[19].created_at);
});
