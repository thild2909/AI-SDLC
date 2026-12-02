// Behaviour frozen: replays the orders scenario and requires byte-identical serialised responses vs the recording
// made on the snapshot (status, headers in order, body in key order).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { run } from './orders-scenario.ts';

const golden = JSON.parse(readFileSync(new URL('./orders.golden.json', import.meta.url), 'utf8')) as string[];

test('behaviour-frozen: the orders golden suite replays byte-identically', () => {
  const actual = run();
  assert.equal(actual.length, golden.length);
  const diffs = actual.flatMap((a, i) => (a === golden[i] ? [] : [`#${i}\n  want ${golden[i]}\n  got  ${a}`]));
  assert.equal(diffs.length, 0, diffs.slice(0, 5).join('\n'));
});
