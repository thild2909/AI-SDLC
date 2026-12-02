import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../../packages/db/src/index.ts';
import { publishPending } from '../src/outbox/publisher.ts';
import { T0, captured, insertOutbox } from './helpers.ts';

test('publishes due rows in order and marks them published', async () => {
  const db = openDb();
  insertOutbox(db, captured('evt_1', 'ch_1'));
  insertOutbox(db, captured('evt_2', 'ch_2'));
  const seen: string[] = [];
  const r = await publishPending(db, { publish: async (e) => void seen.push(e.event_id) }, T0);
  assert.equal(r.published, 2);
  assert.equal(r.failed, 0);
  assert.deepEqual(seen, ['evt_1', 'evt_2']);
  assert.equal((await publishPending(db, { publish: async () => assert.fail('already published') }, T0 + 1)).published, 0);
});

test('a failed publish is not marked published and is retried later', async () => {
  const db = openDb();
  insertOutbox(db, captured('evt_1', 'ch_1'));
  const r = await publishPending(db, { publish: async () => { throw new Error('broker down'); } }, T0);
  assert.equal(r.published, 0);
  assert.equal(r.failed, 1);
  const row = db.prepare('SELECT attempts, published_at, last_error, next_attempt_at FROM outbox').get() as { attempts: number; published_at: number | null; last_error: string; next_attempt_at: number };
  assert.equal(row.attempts, 1);
  assert.equal(row.published_at, null);
  assert.equal(row.last_error, 'broker down');
  assert.ok(row.next_attempt_at > T0);
  let ok = 0;
  for (let t = T0; t <= T0 + 3_600_000 && ok === 0; t += 10_000) ok += (await publishPending(db, { publish: async () => {} }, t)).published;
  assert.equal(ok, 1);
});
