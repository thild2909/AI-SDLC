import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EVENT_VALIDATORS, validateChargeCreatedV1, validateEvent } from '../src/index.ts';

const created = {
  type: 'charge.created', version: 1, event_id: 'evt_1', charge_id: 'ch_1', merchant_id: 'm_1',
  amount_minor: 1000, currency: 'USD', occurred_at: '2026-01-15T10:00:00.000Z',
};

test('ChargeCreatedV1 validates', () => {
  assert.equal(validateChargeCreatedV1(created).ok, true);
  const bad = validateChargeCreatedV1({ ...created, amount_minor: 10.5, currency: 'usd', extra: 1 });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.deepEqual(bad.issues.map((i) => i.path).sort(), ['$.amount_minor', '$.currency', '$.extra']);
});

test('validateEvent dispatches on type@version', () => {
  assert.equal(validateEvent(created).ok, true);
  assert.equal(validateEvent({ ...created, type: 'charge.refunded' }).ok, true);
  assert.equal(validateEvent({ ...created, version: 2 }).ok, false);
  for (const k of ['charge.captured@1', 'charge.created@1', 'charge.refunded@1']) assert.equal(typeof EVENT_VALIDATORS[k], 'function', k);
});
