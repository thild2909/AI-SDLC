import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../../packages/db/src/index.ts';
import { settle } from '../src/settlement/consumer.ts';
import { T0 } from './helpers.ts';

const refund = (event_id: string) => ({
  type: 'refund.created' as const, version: 1 as const, event_id, refund_id: 're_1', charge_id: 'ch_1', merchant_id: 'm_a',
  amount_minor: 3000, currency: 'USD', reason: 'r', occurred_at: '2026-01-15T10:00:00.000Z',
});

test('refund.created posts two entries once per refund_id', () => {
  const db = openDb();
  assert.equal(settle(db, refund('evt_1'), T0), 'applied');
  assert.equal(settle(db, refund('evt_1'), T0), 'duplicate');
  assert.equal(settle(db, refund('evt_2'), T0), 'duplicate');
  assert.equal((db.prepare('SELECT count(*) AS n FROM ledger_entries').get() as { n: number }).n, 2);
});
