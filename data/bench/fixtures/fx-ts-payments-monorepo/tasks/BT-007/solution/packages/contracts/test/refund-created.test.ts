import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateEvent, validateRefundCreatedV1 } from '../src/index.ts';

const e = {
  type: 'refund.created', version: 1, event_id: 'evt_1', refund_id: 're_1', charge_id: 'ch_1', merchant_id: 'm_1',
  amount_minor: 3000, currency: 'USD', reason: 'item returned', occurred_at: '2026-01-15T10:00:00.000Z',
};

test('RefundCreatedV1 validates and is registered', () => {
  assert.equal(validateRefundCreatedV1(e).ok, true);
  assert.equal(validateEvent(e).ok, true);
  assert.equal(validateRefundCreatedV1({ ...e, amount_minor: 0 }).ok, false);
  assert.equal(validateRefundCreatedV1({ ...e, refund_id: undefined }).ok, false);
});
