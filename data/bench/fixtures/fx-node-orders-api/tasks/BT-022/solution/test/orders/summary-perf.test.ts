import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/sql/database.ts';
import { loadMigrations, migrateUp } from '../../src/sql/migrator.ts';
import { createContext } from '../../src/context.ts';
import { seedDemo } from '../../src/seed.ts';
import { handle } from '../../src/app.ts';

test('summary for the key account uses indexes (no full scans of order_items)', async () => {
  const sql = openDatabase();
  migrateUp(sql, await loadMigrations());
  const plan = sql.prepare(`EXPLAIN QUERY PLAN SELECT count(DISTINCT o.id), sum(i.qty * i.unit_cents)
    FROM orders o LEFT JOIN order_items i ON i.order_id = o.id WHERE o.tenant_id = ? AND o.customer_id = ?`).all('t1', 'c')
    .map((r) => String(r.detail));
  assert.ok(!plan.some((d) => /^SCAN i\b|SCAN order_items/.test(d)), plan.join('\n'));
});

test('summary stays fast on the demo dataset', async () => {
  const sql = openDatabase();
  migrateUp(sql, await loadMigrations());
  seedDemo(sql);
  const ctx = createContext(sql);
  const t0 = performance.now();
  for (let k = 1; k <= 20; k++) {
    const r = handle(ctx, { method: 'GET', url: `/v1/orders/ord_${String(4 * k).padStart(6, '0')}/summary`, headers: { 'x-tenant-id': 't1' } });
    assert.equal(r.status, 200);
  }
  assert.ok(performance.now() - t0 < 2000);
});
