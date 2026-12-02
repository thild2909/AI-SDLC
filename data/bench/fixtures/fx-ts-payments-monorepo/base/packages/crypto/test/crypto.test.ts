import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSealed, open, seal } from '../src/index.ts';

const key = new Uint8Array(32).fill(3);

test('seal/open round-trip, ciphertext differs per call', () => {
  const a = seal('top secret', key);
  const b = seal('top secret', key);
  assert.ok(isSealed(a));
  assert.notEqual(a, b);
  assert.ok(!a.includes('top secret'));
  assert.equal(open(a, key), 'top secret');
});

test('wrong key or tampering fails', () => {
  const s = seal('x', key);
  assert.throws(() => open(s, new Uint8Array(32).fill(4)));
  assert.throws(() => open(s.slice(0, -2) + 'AA', key));
  assert.throws(() => seal('x', new Uint8Array(16)), RangeError);
});
