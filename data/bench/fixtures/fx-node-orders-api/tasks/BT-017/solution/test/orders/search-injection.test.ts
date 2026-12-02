import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/sql/database.ts';
import { loadMigrations, migrateUp } from '../../src/sql/migrator.ts';
import { createContext } from '../../src/context.ts';
import { handle } from '../../src/app.ts';

async function setup() {
  const sql = openDatabase();
  migrateUp(sql, await loadMigrations());
  const ins = sql.prepare('INSERT INTO orders (id, tenant_id, customer_id, customer_name, total_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  ins.run('o1', 't1', 'c1', '50% Deals', 1, '2026-01-01T00:00:00Z');
  ins.run('o2', 't1', 'c2', '500 Club', 2, '2026-01-02T00:00:00Z');
  ins.run('o3', 't2', 'c3', 'Other tenant', 3, '2026-01-03T00:00:00Z');
  return createContext(sql);
}
const get = (ctx: ReturnType<typeof createContext>, qs: string) =>
  handle(ctx, { method: 'GET', url: `/v1/orders/search?${qs}`, headers: { 'x-tenant-id': 't1' } });
const ids = (r: { body: unknown }) => (r.body as { items: { id: string }[] }).items.map((o) => o.id);

test('q injection does not escape the tenant filter', async () => {
  const ctx = await setup();
  const r = get(ctx, `q=${encodeURIComponent("' OR 1=1 --")}`);
  assert.equal(r.status, 200);
  assert.deepEqual(ids(r), []);
});

test('LIKE wildcards in q are literal', async () => {
  const ctx = await setup();
  assert.deepEqual(ids(get(ctx, 'q=50%25')), ['o1']);
});

test('sort and dir are whitelisted', async () => {
  const ctx = await setup();
  for (const qs of ['sort=id', `sort=${encodeURIComponent('(SELECT 1)')}`, 'dir=sideways', `dir=${encodeURIComponent('asc, 1')}`]) {
    const r = get(ctx, qs);
    assert.equal(r.status, 400, qs);
    assert.deepEqual(r.body, { error: 'INVALID_SORT' });
  }
  assert.deepEqual(ids(get(ctx, 'sort=TOTAL&dir=DESC')), ['o2', 'o1']);
});
