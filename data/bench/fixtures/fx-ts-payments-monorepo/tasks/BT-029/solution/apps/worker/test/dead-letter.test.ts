import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../../packages/db/src/index.ts';
import { publishPending, retryDelayMs } from '../src/outbox/publisher.ts';
import { T0, captured, insertOutbox } from './helpers.ts';

test('ADR-0007 backoff schedule', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(retryDelayMs), [30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000]);
});

test('poison event is dead-lettered after 5 retries', async () => {
  const db = openDb();
  insertOutbox(db, captured('evt_1', 'ch_1'));
  let calls = 0;
  for (let t = T0; t <= T0 + 3_600_000; t += 10_000) await publishPending(db, { publish: async () => { calls++; throw new Error('nope'); } }, t);
  assert.equal(calls, 6);
  assert.equal((db.prepare('SELECT count(*) AS n FROM outbox').get() as { n: number }).n, 0);
  const dead = db.prepare('SELECT event_id, attempts, last_error FROM outbox_dead_letter').get() as { event_id: string; attempts: number; last_error: string };
  assert.deepEqual({ ...dead }, { event_id: 'evt_1', attempts: 6, last_error: 'nope' });
});
