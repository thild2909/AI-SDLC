// Golden HTTP suite: replays the recorded request/response pairs (recorded on the pre-refactor snapshot) against the
// request handler and requires byte-identical serialised responses (status, headers in order, body in key order).
// Also asserts the refactor really happened: the two repositories exist and no route module contains SQL.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { openDatabase } from '../../src/sql/database.ts';
import { loadMigrations, migrateUp } from '../../src/sql/migrator.ts';
import { bindPool } from '../../src/db/pool.ts';
import { handle } from '../../src/app.ts';
import { requests, seed } from './scenario.ts';

const golden = JSON.parse(readFileSync(new URL('./customers-invoices.golden.json', import.meta.url), 'utf8')) as
  { request: unknown; response: string }[];

test('AC-1: recorded golden suite replays byte-identically', async () => {
  const db = openDatabase(':memory:');
  migrateUp(db, await loadMigrations());
  seed(db);
  bindPool(db);
  const reqs = requests();
  assert.equal(reqs.length, golden.length);
  const diffs: string[] = [];
  reqs.forEach((req, i) => {
    assert.deepEqual(JSON.parse(JSON.stringify(req)), golden[i].request, `scenario drifted at #${i}`);
    let actual: string;
    try { actual = JSON.stringify(handle(req)); } catch (e) { actual = `THREW ${(e as Error).message}`; }
    if (actual !== golden[i].response) diffs.push(`#${i} ${JSON.stringify(req)}\n  want ${golden[i].response}\n  got  ${actual}`);
  });
  assert.equal(diffs.length, 0, `${diffs.length}/${golden.length} responses differ:\n${diffs.slice(0, 5).join('\n')}`);
});

test('AC-2: SQL lives in the repositories, not in src/routes', () => {
  for (const f of ['src/modules/customers/customers.repository.ts', 'src/modules/invoices/invoices.repository.ts']) {
    assert.ok(existsSync(f), `${f} is missing`);
  }
  const offenders: string[] = [];
  for (const f of readdirSync('src/routes')) {
    const text = readFileSync(`src/routes/${f}`, 'utf8');
    if (/\b(SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/.test(text)) offenders.push(`${f}: inline SQL`);
    if (/from\s+['"](node:sqlite|\.\.\/db\/pool\.ts)['"]/.test(text)) offenders.push(`${f}: imports the db`);
  }
  assert.deepEqual(offenders, []);
});
