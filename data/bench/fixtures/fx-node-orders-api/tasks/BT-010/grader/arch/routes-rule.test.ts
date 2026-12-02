// The project's dependency rules (.dependency-rules.json, checked by scripts/check-deps.ts) must forbid
// src/routes/** from importing node:sqlite or src/db/pool.ts — verified on a synthetic dependency graph.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findViolations, loadRules } from '../../scripts/check-deps.ts';

test('AC-2: a rule forbids routes → node:sqlite and routes → src/db/pool.ts', () => {
  const rules = loadRules(process.cwd());
  const graph = new Map<string, string[]>([
    ['src/routes/fake-a.ts', ['node:sqlite']],
    ['src/routes/nested/fake-b.ts', ['src/db/pool.ts']],
    ['src/app.ts', ['src/db/pool.ts', 'src/routes/fake-a.ts']],
    ['src/modules/customers/customers.repository.ts', ['src/db/pool.ts']],
  ]);
  const v = findViolations(rules, graph);
  const flagged = (from: string, to: string) => v.some((x) => x.from === from && x.to === to);
  assert.ok(flagged('src/routes/fake-a.ts', 'node:sqlite'), 'routes → node:sqlite not forbidden');
  assert.ok(flagged('src/routes/nested/fake-b.ts', 'src/db/pool.ts'), 'routes → src/db/pool.ts not forbidden');
  assert.ok(!v.some((x) => x.from === 'src/app.ts'), 'the composition root may use the pool');
  assert.ok(!v.some((x) => x.from.startsWith('src/modules/') && x.to === 'src/db/pool.ts'), 'repositories may use the pool');
});
