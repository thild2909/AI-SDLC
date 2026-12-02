import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDb, seedOrders } from '../../src/db.ts';
import { listOrders } from '../../src/modules/orders/orders.repository.ts';

test('pagination returns every order exactly once when timestamps collide', () => {
  const db = createDb(seedOrders(41, 4));
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const p = listOrders(db, 10, cursor);
    ids.push(...p.items.map((o) => o.id));
    cursor = p.next_cursor ?? undefined;
  } while (cursor);
  assert.equal(ids.length, 41);
  assert.equal(new Set(ids).size, 41);
});
