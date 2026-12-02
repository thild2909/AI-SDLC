// Property-style tests (no fast-check in this dependency-free repo: a seeded generator drives many cases).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CURRENCY_EXPONENTS } from '../../money/src/index.ts';
import { addMoney, fromMajor, moneyV2, sumMoney, toMajor } from '../src/index.ts';

function lcg(seed: number) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
}

const decimal = (minor: number, exp: number) =>
  exp === 0 ? String(minor) : `${Math.floor(minor / 10 ** exp)}.${String(minor % 10 ** exp).padStart(exp, '0')}`;

for (const [currency, exp] of Object.entries(CURRENCY_EXPONENTS)) {
  test(`toMajor(fromMajor(x)) round-trips for ${currency} (exponent ${exp})`, () => {
    const rnd = lcg(exp * 7919 + currency.charCodeAt(0));
    for (let i = 0; i < 1000; i++) {
      const minor = Math.floor(rnd() * 10 ** (1 + (i % 10)));
      const x = Number(decimal(minor, exp));
      const m = fromMajor(x, currency);
      assert.equal(m.amount_minor, String(minor));
      assert.equal(toMajor(m), x);
    }
  });
}

test('fromMajor rejects excess precision and unknown currencies', () => {
  assert.throws(() => fromMajor(0.001, 'USD'), RangeError);
  assert.throws(() => fromMajor(1.5, 'JPY'), RangeError);
  assert.throws(() => fromMajor(1, 'XXX'), RangeError);
});

test('summing 1,000 x 0.10 USD is exact', () => {
  const total = sumMoney(Array.from({ length: 1000 }, () => fromMajor(0.1, 'USD')), 'USD');
  assert.equal(total.amount_minor, '10000');
  assert.equal(toMajor(total), 100);
  assert.throws(() => addMoney(moneyV2(1, 'USD'), moneyV2(1, 'EUR')), RangeError);
});
