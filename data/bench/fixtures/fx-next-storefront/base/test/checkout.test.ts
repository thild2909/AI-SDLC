import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb } from '../lib/db/client.ts';
import { validateCheckout } from '../lib/checkout/validate.ts';
import { call } from './helpers.ts';

beforeEach(() => resetDb(':memory:'));

const VALID = {
  name: 'Alice Example', email: 'alice@example.com', address: '1 Main St', city: 'Springfield', postal_code: '12345',
  card_number: '4242 4242 4242 4242', exp_month: '12', exp_year: '2030', cvc: '123',
};

test('validateCheckout accepts a complete form and flags expired cards', () => {
  assert.deepEqual(validateCheckout(VALID, new Date('2026-06-01')), {});
  assert.ok(validateCheckout({ ...VALID, exp_year: '2026', exp_month: '01' }, new Date('2026-06-01')).exp_year);
});

test('checkout page renders the form', async () => {
  const res = await call('/checkout');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<form[^>]+action="\/api\/checkout"/);
});

test('submitting an empty form re-renders it with errors (422)', async () => {
  const res = await call('/api/checkout', { method: 'POST', form: {} });
  assert.equal(res.status, 422);
  assert.match(await res.text(), /Enter your full name/);
});

test('submitting a valid form redirects to the confirmation page', async () => {
  const res = await call('/api/checkout', { method: 'POST', form: VALID });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/checkout/confirmation');
});
