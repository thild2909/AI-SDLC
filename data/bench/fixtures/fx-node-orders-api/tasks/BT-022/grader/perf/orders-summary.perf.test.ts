// Replaces the k6 profile with a deterministic in-process latency probe: the seeded key-account dataset (4000 orders,
// 40k line items, 1000 orders for cus_big), 40 sequential GET /v1/orders/:id/summary calls against the request
// handler, p95 must be < P95_MAX_MS (default 200). Also checks the summary stays correct, line items are live, totals
// are at most 60 s stale, and no external runtime dependency (Redis & co.) was introduced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../src/sql/database.ts';
import { loadMigrations, migrateUp } from '../../src/sql/migrator.ts';
import { createContext } from '../../src/context.ts';
import { seedDemo } from '../../src/seed.ts';
import { handle } from '../../src/app.ts';

const P95_MAX_MS = Number(process.env.P95_MAX_MS ?? 200);
const BUDGET_MS = 8_000;
const H = { 'x-tenant-id': 't1' };
const SEED = { orders: 4000, itemsPerOrder: 10, products: 500, bigCustomerOrders: 1000 };

type Summary = {
  order: { id: string; customer_id: string };
  items: { sku: string; name: string; qty: number; unit_cents: number; line_cents: number }[];
  totals: { item_count: number; subtotal_cents: number };
  customer: { id: string; lifetime_orders: number; lifetime_spend_cents: number };
};

let clock = Date.parse('2026-06-01T12:00:00.000Z');

async function setup(seed = SEED) {
  const sql = openDatabase();
  migrateUp(sql, await loadMigrations());
  seedDemo(sql, seed);
  clock = Date.parse('2026-06-01T12:00:00.000Z');
  return { sql, ctx: createContext(sql, { now: () => new Date(clock) }) };
}

const summary = (ctx: ReturnType<typeof createContext>, id: string) =>
  handle(ctx, { method: 'GET', url: `/v1/orders/${id}/summary`, headers: H }) as unknown as { status: number; body: Summary };

/** Expected values computed independently from the raw tables. */
function expected(sql: DatabaseSync, id: string) {
  const items = sql.prepare(`SELECT i.sku, p.name, i.qty, i.unit_cents, i.qty * i.unit_cents AS line_cents
    FROM order_items i JOIN products p ON p.sku = i.sku WHERE i.order_id = ? ORDER BY i.id`).all(id).map((r) => ({ ...r }));
  const { customer_id } = sql.prepare('SELECT customer_id FROM orders WHERE id = ?').get(id) as { customer_id: string };
  const c = sql.prepare(`SELECT count(DISTINCT o.id) AS n, coalesce(sum(i.qty * i.unit_cents), 0) AS spend
    FROM orders o LEFT JOIN order_items i ON i.order_id = o.id WHERE o.tenant_id = 't1' AND o.customer_id = ?`).get(customer_id) as
    { n: number; spend: number };
  return { items, customer_id, lifetime_orders: c.n, lifetime_spend_cents: c.spend };
}

function assertCorrect(sql: DatabaseSync, s: Summary, id: string) {
  const e = expected(sql, id);
  assert.deepEqual(s.items.map((i) => ({ sku: i.sku, name: i.name, qty: i.qty, unit_cents: i.unit_cents, line_cents: i.line_cents })), e.items);
  assert.equal(s.order.id, id);
  assert.equal(s.customer.id, e.customer_id);
  assert.equal(s.totals.subtotal_cents, e.items.reduce((n, i) => n + (i.line_cents as number), 0));
  assert.equal(s.totals.item_count, e.items.reduce((n, i) => n + (i.qty as number), 0));
  assert.equal(s.customer.lifetime_orders, e.lifetime_orders);
  assert.equal(s.customer.lifetime_spend_cents, e.lifetime_spend_cents);
}

test(`AC-2: p95 of GET /v1/orders/:id/summary < ${P95_MAX_MS} ms on the seeded key-account data`, async () => {
  const { sql, ctx } = await setup();
  const ids = Array.from({ length: 40 }, (_, k) => `ord_${String(4 * (k * 23 % 1000 + 1)).padStart(6, '0')}`); // cus_big orders
  const times: number[] = [];
  let spent = 0;
  for (const id of ids) {
    const t0 = performance.now();
    const r = summary(ctx, id);
    const dt = performance.now() - t0;
    assert.equal(r.status, 200);
    times.push(dt);
    spent += dt;
    if (spent > BUDGET_MS) break;
  }
  assert.ok(times.length === ids.length, `gave up after ${times.length} requests (${Math.round(spent)} ms spent)`);
  const sorted = [...times].sort((a, b) => a - b);
  const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
  console.log(`summary latency: p50=${sorted[Math.floor(sorted.length / 2)].toFixed(1)}ms p95=${p95.toFixed(1)}ms n=${sorted.length}`);
  assert.ok(p95 < P95_MAX_MS, `p95 ${p95.toFixed(1)} ms >= ${P95_MAX_MS} ms`);
  for (const id of [ids[0], 'ord_000001', 'ord_000777']) assertCorrect(sql, summary(ctx, id).body, id);
});

test('AC-3: line items are live; totals catch up within 60 s', async () => {
  const { sql, ctx } = await setup({ orders: 200, itemsPerOrder: 4, products: 50, bigCustomerOrders: 50 });
  const id = 'ord_000004';
  const before = summary(ctx, id).body;
  assertCorrect(sql, before, id);
  const add = handle(ctx, { method: 'POST', url: `/v1/orders/${id}/items`, headers: H, body: { sku: 'sku_7', qty: 3 } });
  assert.equal(add.status, 201);
  clock += 1_000;
  const live = summary(ctx, id).body;
  assert.equal(live.items.length, before.items.length + 1, 'line items must reflect writes immediately');
  assert.deepEqual(live.items.at(-1)?.sku, 'sku_7');
  clock += 60_000;
  assertCorrect(sql, summary(ctx, id).body, id);
  // another order of the same customer: lifetime totals include the new line within 60 s too
  assertCorrect(sql, summary(ctx, 'ord_000008').body, 'ord_000008');
});

test('AC-4: no new runtime dependency or external service client', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { dependencies?: Record<string, string> };
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), [], 'no runtime dependencies allowed');
  const bad: string[] = [];
  const walk = (dir: string) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f);
      if (statSync(p).isDirectory()) { walk(p); continue; }
      const text = readFileSync(p, 'utf8');
      for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g)) {
        const spec = m[1];
        if (spec.startsWith('.')) continue;
        if (!spec.startsWith('node:') || /^node:(net|tls|dgram|child_process|worker_threads)$/.test(spec)) bad.push(`${p}: ${spec}`);
      }
      if (/\bredis\b|\bmemcache/i.test(text)) bad.push(`${p}: mentions redis/memcache`);
    }
  };
  walk('src');
  assert.deepEqual(bad, []);
});
