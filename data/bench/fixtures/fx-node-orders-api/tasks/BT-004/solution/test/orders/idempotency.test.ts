import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/sql/database.ts';
import { loadMigrations, migrateUp } from '../../src/sql/migrator.ts';
import { createContext } from '../../src/context.ts';
import { handle } from '../../src/app.ts';

async function setup() {
  const sql = openDatabase();
  migrateUp(sql, await loadMigrations());
  let n = 0;
  return { sql, ctx: createContext(sql, { now: () => new Date('2026-03-01T10:00:00.000Z'), newId: () => `ord_${++n}` }) };
}
const H = { 'x-tenant-id': 'tenant-a', 'idempotency-key': 'k1' };
const B = { customer_id: 'cus_1', total_cents: 100 };
const orders = (sql: ReturnType<typeof openDatabase>) => (sql.prepare('SELECT count(*) AS n FROM orders').get() as { n: number }).n;

test('replays the stored response for a repeated key', async () => {
  const { sql, ctx } = await setup();
  const a = await handle(ctx, { method: 'POST', url: '/v1/orders', headers: H, body: B });
  const b = await handle(ctx, { method: 'POST', url: '/v1/orders', headers: H, body: B });
  assert.equal(a.status, 201);
  assert.deepEqual(b.body, a.body);
  assert.equal(b.headers['idempotent-replayed'], 'true');
  assert.equal(orders(sql), 1);
});

test('rejects a reused key with another body', async () => {
  const { ctx } = await setup();
  await handle(ctx, { method: 'POST', url: '/v1/orders', headers: H, body: B });
  const r = await handle(ctx, { method: 'POST', url: '/v1/orders', headers: H, body: { ...B, total_cents: 5 } });
  assert.equal(r.status, 422);
  assert.deepEqual(r.body, { error: 'IDEMPOTENCY_KEY_REUSED' });
});

test('concurrent duplicates create one order', async () => {
  const { sql, ctx } = await setup();
  const rs = await Promise.all([1, 2, 3].map(() => handle(ctx, { method: 'POST', url: '/v1/orders', headers: H, body: B })));
  assert.equal(orders(sql), 1);
  assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409, 409]);
});
