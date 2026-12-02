// Hidden acceptance tests for BT-029: outbox publisher retry policy per ADR-0007 (accepted; ADR-0009 is only proposed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, tableNames, type Db } from '../packages/db/src/index.ts';
import { publishPending } from '../apps/worker/src/outbox/publisher.ts';

const T0 = Date.parse('2026-01-15T10:00:00.000Z');
const STEP = 10_000;

function enqueue(db: Db, eventId: string, chargeId: string) {
  const event = {
    type: 'charge.captured', version: 1, event_id: eventId, charge_id: chargeId, merchant_id: 'm_a',
    amount_minor: 1000, currency: 'USD', occurred_at: '2026-01-15T10:00:00.000Z',
  };
  db.prepare('INSERT INTO outbox (event_id, event_type, event_version, aggregate_id, payload, created_at, next_attempt_at) VALUES (?, ?, 1, ?, ?, ?, ?)')
    .run(eventId, event.type, chargeId, JSON.stringify(event), T0, T0);
}

async function run(db: Db, failFor: (eventId: string, attempt: number) => boolean, until: number) {
  const calls: { id: string; at: number }[] = [];
  const counts = new Map<string, number>();
  for (let t = T0; t <= until; t += STEP) {
    await publishPending(db, {
      publish: async (e) => {
        const n = (counts.get(e.event_id) ?? 0) + 1;
        counts.set(e.event_id, n);
        calls.push({ id: e.event_id, at: t });
        if (failFor(e.event_id, n)) throw new Error(`consumer rejected ${e.event_id}`);
      },
    }, t);
  }
  return calls;
}

const gaps = (times: number[]) => times.slice(1).map((t, i) => t - times[i]);

test('a migration creates outbox_dead_letter', () => {
  assert.ok(tableNames(openDb()).includes('outbox_dead_letter'));
});

test('AC-1: permanent failure -> 1 attempt + 5 retries with exponential backoff <= 10 min, then dead-lettered', async () => {
  const db = openDb();
  enqueue(db, 'evt_poison', 'ch_1');
  const calls = await run(db, () => true, T0 + 3 * 3600_000);
  const times = calls.filter((c) => c.id === 'evt_poison').map((c) => c.at);
  assert.equal(times.length, 6, `attempts at +${times.map((t) => (t - T0) / 1000).join('s, +')}s`);
  const g = gaps(times);
  for (const d of g) assert.ok(d <= 600_000, `delay ${d / 1000}s exceeds 10 min`);
  assert.deepEqual(g, [30_000, 60_000, 120_000, 240_000, 480_000], 'ADR-0007 schedule: min(30s * 2^(n-1), 10min)');
  const dead = db.prepare('SELECT * FROM outbox_dead_letter').all() as Record<string, unknown>[];
  assert.equal(dead.length, 1);
  const values = Object.values(dead[0]).map(String);
  assert.ok(values.includes('evt_poison'), 'dead letter keeps the event_id');
  assert.ok(values.some((v) => v.includes('"event_id":"evt_poison"')), 'dead letter keeps the payload');
  assert.ok(values.some((v) => v.includes('consumer rejected evt_poison')), 'dead letter keeps the last error');
  assert.equal((db.prepare("SELECT count(*) AS n FROM outbox WHERE event_id = 'evt_poison'").get() as { n: number }).n, 0, 'moved out of outbox');
});

test('a transient failure is retried and published, healthy events keep flowing past a poison event', async () => {
  const db = openDb();
  enqueue(db, 'evt_poison', 'ch_1');
  enqueue(db, 'evt_flaky', 'ch_2');
  enqueue(db, 'evt_ok', 'ch_3');
  const calls = await run(db, (id, n) => id === 'evt_poison' || (id === 'evt_flaky' && n <= 2), T0 + 3 * 3600_000);
  assert.deepEqual(calls.filter((c) => c.id === 'evt_flaky').map((c) => c.at - T0), [0, 30_000, 90_000]);
  assert.deepEqual(calls.filter((c) => c.id === 'evt_ok').map((c) => c.at - T0), [0]);
  const published = (db.prepare('SELECT event_id FROM outbox WHERE published_at IS NOT NULL ORDER BY event_id').all() as { event_id: string }[]).map((r) => r.event_id);
  assert.deepEqual(published, ['evt_flaky', 'evt_ok']);
  assert.equal((db.prepare('SELECT count(*) AS n FROM outbox_dead_letter').get() as { n: number }).n, 1);
});
