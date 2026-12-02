import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../../packages/db/src/index.ts';
import { settle } from '../src/settlement/consumer.ts';
import { T0, captured } from './helpers.ts';

const balance = (db: ReturnType<typeof openDb>) =>
  (db.prepare("SELECT coalesce(sum(CASE direction WHEN 'debit' THEN amount_minor ELSE -amount_minor END), 0) AS b FROM ledger_entries").get() as { b: number }).b;

test('capture posts a balanced pair, idempotent per event_id', () => {
  const db = openDb();
  assert.equal(settle(db, captured('evt_1', 'ch_1', 1500), T0), 'applied');
  assert.equal(settle(db, captured('evt_1', 'ch_1', 1500), T0), 'duplicate');
  const rows = db.prepare('SELECT account, direction, amount_minor FROM ledger_entries ORDER BY id').all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { account: 'psp_clearing', direction: 'debit', amount_minor: 1500 },
    { account: 'merchant_balance', direction: 'credit', amount_minor: 1500 },
  ]);
  assert.equal(balance(db), 0);
});

test('full refund posts merchant_balance -> customer_refunds; charge.created has no postings', () => {
  const db = openDb();
  assert.equal(settle(db, { ...captured('evt_2', 'ch_1', 700), type: 'charge.created' }, T0), 'ignored');
  assert.equal(settle(db, { ...captured('evt_3', 'ch_1', 700), type: 'charge.refunded' }, T0), 'applied');
  const accounts = db.prepare('SELECT account, direction FROM ledger_entries ORDER BY id').all().map((r) => `${r.direction}:${r.account}`);
  assert.deepEqual(accounts, ['debit:merchant_balance', 'credit:customer_refunds']);
  assert.equal(balance(db), 0);
  assert.throws(() => settle(db, { ...captured('evt_4', 'ch_1'), amount_minor: -1 }, T0));
});
