import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exponentOf, formatMinor, isCurrency } from '../src/index.ts';

test('currency exponents', () => {
  assert.equal(exponentOf('USD'), 2);
  assert.equal(exponentOf('JPY'), 0);
  assert.equal(exponentOf('KWD'), 3);
  assert.throws(() => exponentOf('XXX'), RangeError);
  assert.equal(isCurrency('EUR'), true);
  assert.equal(isCurrency('eur'), false);
});

test('formatMinor', () => {
  assert.equal(formatMinor(1234, 'USD'), '12.34 USD');
  assert.equal(formatMinor(5, 'USD'), '0.05 USD');
  assert.equal(formatMinor(500, 'JPY'), '500 JPY');
  assert.equal(formatMinor('-1234', 'KWD'), '-1.234 KWD');
});
