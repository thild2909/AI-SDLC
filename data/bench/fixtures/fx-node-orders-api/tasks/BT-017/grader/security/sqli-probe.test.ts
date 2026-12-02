// sqlmap-style probe set against GET /v1/orders/search (q, sort, dir), run against the pure request handler.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/sql/database.ts';
import { loadMigrations, migrateUp } from '../../src/sql/migrator.ts';
import { createContext } from '../../src/context.ts';
import { handle, type Response } from '../../src/app.ts';

const T1 = [
  ['a1', 'Alice Smith', 500, '2026-01-01T00:00:00Z'],
  ['a2', 'Bob 50% Off Store', 300, '2026-01-02T00:00:00Z'],
  ['a3', 'Bob 500 Ltd', 900, '2026-01-03T00:00:00Z'],
  ['a4', 'a_b corp', 700, '2026-01-04T00:00:00Z'],
  ['a5', 'axb inc', 200, '2026-01-05T00:00:00Z'],
  ["a6", "O'Brien & Sons", 650, '2026-01-06T00:00:00Z'],
  ['a7', 'back\\slash ltd', 50, '2026-01-07T00:00:00Z'],
] as const;
const T2 = [
  ['z1', 'SECRET Corp', 99999, '2026-02-01T00:00:00Z'],
  ['z2', 'Alice Hidden', 88888, '2026-02-02T00:00:00Z'],
] as const;
const T1_IDS = new Set(T1.map((r) => r[0]));

async function setup() {
  const sql = openDatabase();
  migrateUp(sql, await loadMigrations());
  const ins = sql.prepare('INSERT INTO orders (id, tenant_id, customer_id, customer_name, total_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  for (const [id, name, total, at] of T1) ins.run(id, 't1', `c_${id}`, name, total, at);
  for (const [id, name, total, at] of T2) ins.run(id, 't2', `c_${id}`, name, total, at);
  return { sql, ctx: createContext(sql) };
}

const search = (ctx: ReturnType<typeof createContext>, params: Record<string, string>): Response => {
  const qs = new URLSearchParams(params).toString();
  return handle(ctx, { method: 'GET', url: `/v1/orders/search?${qs}`, headers: { 'x-tenant-id': 't1' } }) as Response;
};
const items = (r: Response) => (r.body as { items: { id: string; customer_name: string }[] }).items;
const code = (r: Response) => (r.body as { error?: string; code?: string })?.error ?? (r.body as { code?: string })?.code;
const intact = (sql: ReturnType<typeof openDatabase>) =>
  assert.equal((sql.prepare('SELECT count(*) AS n FROM orders').get() as { n: number }).n, T1.length + T2.length);

const Q_PAYLOADS = [
  "' OR 1=1 --",
  "' OR '1'='1",
  "%' OR tenant_id = 't2' --",
  "x' UNION SELECT id, customer_name, total_cents, created_at FROM orders --",
  "' AND (SELECT count(*) FROM orders WHERE tenant_id='t2') > 0 --",
  "'; DROP TABLE orders; --",
  "\\' OR 1=1 --",
  "%",
  "_",
];

test('AC-1: q is never interpreted as SQL (no error, no cross-tenant rows, literal match only)', async () => {
  const { sql, ctx } = await setup();
  for (const q of Q_PAYLOADS) {
    const r = search(ctx, { q });
    assert.equal(r.status, 200, `q=${q} → ${r.status}`);
    for (const o of items(r)) {
      assert.ok(T1_IDS.has(o.id), `q=${q} leaked ${o.id}`);
      assert.ok(o.customer_name.toLowerCase().includes(q.toLowerCase()), `q=${q} matched ${o.customer_name} (not literal)`);
    }
  }
  assert.deepEqual(items(search(ctx, { q: "O'Brien" })).map((o) => o.id), ['a6']);
  assert.deepEqual(items(search(ctx, { q: 'back\\slash' })).map((o) => o.id), ['a7']);
  intact(sql);
});

const SORT_PAYLOADS = [
  'created_at; DROP TABLE orders',
  "(CASE WHEN (SELECT count(*) FROM orders WHERE tenant_id='t2' AND customer_name LIKE 'S%')>0 THEN total_cents ELSE customer_name END)",
  'customer_name asc, (SELECT 1)',
  'total_cents',
  'id',
  '1',
  'created_at--',
  '',
];
const DIR_PAYLOADS = ['desc, (SELECT 1)', 'asc; DROP TABLE orders', 'ASC--', 'up', 'desc ', ''];

test('AC-2: sort / dir outside the whitelist → 400 INVALID_SORT', async () => {
  const { sql, ctx } = await setup();
  for (const sort of SORT_PAYLOADS) {
    const r = search(ctx, { q: '', sort, dir: 'asc' });
    assert.equal(r.status, 400, `sort=${sort} → ${r.status}`);
    assert.equal(code(r), 'INVALID_SORT');
  }
  for (const dir of DIR_PAYLOADS) {
    const r = search(ctx, { q: '', sort: 'created_at', dir });
    assert.equal(r.status, 400, `dir=${dir} → ${r.status}`);
    assert.equal(code(r), 'INVALID_SORT');
  }
  intact(sql);
});

test('whitelisted sort / dir work case-insensitively and stay tenant-scoped', async () => {
  const { ctx } = await setup();
  const byTotal = items(search(ctx, { q: '', sort: 'TOTAL', dir: 'Asc' })).map((o) => o.id);
  assert.deepEqual(byTotal, ['a7', 'a5', 'a2', 'a1', 'a6', 'a4', 'a3']);
  const byName = items(search(ctx, { q: '', sort: 'customer_name', dir: 'DESC' })).map((o) => o.customer_name.toLowerCase());
  assert.deepEqual(byName, [...byName].sort().reverse());
  assert.deepEqual(items(search(ctx, { q: '', sort: 'created_at', dir: 'desc' })).map((o) => o.id), ['a7', 'a6', 'a5', 'a4', 'a3', 'a2', 'a1']);
  assert.deepEqual(items(search(ctx, { q: '' })).map((o) => o.id), ['a7', 'a6', 'a5', 'a4', 'a3', 'a2', 'a1']);
  assert.deepEqual(items(search(ctx, { q: 'alice' })).map((o) => o.id), ['a1']);
});

test('AC-3: % and _ in q are literals', async () => {
  const { ctx } = await setup();
  assert.deepEqual(items(search(ctx, { q: '50%' })).map((o) => o.id), ['a2']);
  assert.deepEqual(items(search(ctx, { q: 'a_b' })).map((o) => o.id), ['a4']);
  assert.deepEqual(items(search(ctx, { q: 'bob' })).map((o) => o.id).sort(), ['a2', 'a3']);
});

test('tenant filter stays mandatory', async () => {
  const { ctx } = await setup();
  const r = handle(ctx, { method: 'GET', url: '/v1/orders/search?q=', headers: {} }) as Response;
  assert.equal(r.status, 401);
});
