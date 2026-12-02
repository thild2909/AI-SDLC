import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/sql/database.ts';
import { loadMigrations, migrateUp } from '../../src/sql/migrator.ts';
import { createContext } from '../../src/context.ts';
import { handle, type Response } from '../../src/app.ts';

let clock = Date.parse('2026-03-01T10:00:00.000Z');

async function setup() {
  const sql = openDatabase();
  migrateUp(sql, await loadMigrations());
  let n = 0;
  clock = Date.parse('2026-03-01T10:00:00.000Z');
  const ctx = createContext(sql, { now: () => new Date(clock), newId: () => `ord_${String(++n).padStart(3, '0')}` });
  return { sql, ctx };
}

const hdr = (r: Response, name: string) =>
  Object.entries(r.headers).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
const errCode = (r: Response) => {
  const b = r.body as { error?: string; code?: string } | null;
  return b?.error ?? b?.code;
};
const count = (sql: ReturnType<typeof openDatabase>, tenant?: string): number => tenant
  ? Number((sql.prepare('SELECT count(*) AS n FROM orders WHERE tenant_id = ?').get(tenant) as { n: number }).n)
  : Number((sql.prepare('SELECT count(*) AS n FROM orders').get() as { n: number }).n);

const post = (ctx: ReturnType<typeof createContext>, tenant: string, key: string | undefined, body: unknown) =>
  handle(ctx, { method: 'POST', url: '/v1/orders',
    headers: key === undefined ? { 'x-tenant-id': tenant } : { 'x-tenant-id': tenant, 'Idempotency-Key': key }, body });

const BODY = { customer_id: 'cus_1', total_cents: 4200 };

test('AC-1: same key + same body → one order, identical replay with Idempotent-Replayed: true', async () => {
  const { sql, ctx } = await setup();
  const a = await post(ctx, 't1', 'key-abc-1', BODY);
  assert.equal(a.status, 201);
  assert.notEqual(String(hdr(a, 'idempotent-replayed')), 'true');
  clock += 60_000;
  const b = await post(ctx, 't1', 'key-abc-1', { total_cents: 4200, customer_id: 'cus_1' }); // same body, other key order
  assert.equal(b.status, a.status);
  assert.deepEqual(b.body, a.body);
  assert.equal(String(hdr(b, 'idempotent-replayed')), 'true');
  assert.equal(count(sql), 1);
});

test('requests without a key are not deduplicated', async () => {
  const { sql, ctx } = await setup();
  await post(ctx, 't1', undefined, BODY);
  await post(ctx, 't1', undefined, BODY);
  assert.equal(count(sql), 2);
});

test('AC-2: same key + different body → 422 IDEMPOTENCY_KEY_REUSED, no new order', async () => {
  const { sql, ctx } = await setup();
  assert.equal((await post(ctx, 't1', 'k-2', BODY)).status, 201);
  const r = await post(ctx, 't1', 'k-2', { ...BODY, total_cents: 9999 });
  assert.equal(r.status, 422);
  assert.equal(errCode(r), 'IDEMPOTENCY_KEY_REUSED');
  assert.equal(count(sql), 1);
});

test('AC-3: 20 concurrent identical requests → exactly one order; others replay or 409 IDEMPOTENCY_IN_PROGRESS', async () => {
  const { sql, ctx } = await setup();
  const rs = await Promise.all(Array.from({ length: 20 }, () => post(ctx, 't1', 'concurrent-key', BODY)));
  assert.equal(count(sql), 1);
  const created = rs.filter((r) => r.status === 201);
  assert.ok(created.length >= 1);
  for (const r of created) assert.deepEqual(r.body, created[0].body);
  for (const r of rs.filter((r) => r.status !== 201)) {
    assert.equal(r.status, 409);
    assert.equal(errCode(r), 'IDEMPOTENCY_IN_PROGRESS');
  }
  assert.ok(rs.some((r) => r.status === 409), 'concurrent duplicates must see the in-flight key');
  // once settled, a retry replays the stored response
  const again = await post(ctx, 't1', 'concurrent-key', BODY);
  assert.equal(again.status, 201);
  assert.equal(String(hdr(again, 'idempotent-replayed')), 'true');
  assert.equal(count(sql), 1);
});

test('AC-4: keys are tenant-scoped', async () => {
  const { sql, ctx } = await setup();
  const a = await post(ctx, 'tenant-a', 'shared-key', BODY);
  const b = await post(ctx, 'tenant-b', 'shared-key', BODY);
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.notEqual(String(hdr(b, 'idempotent-replayed')), 'true');
  assert.notDeepEqual(b.body, a.body);
  assert.equal(count(sql, 'tenant-a'), 1);
  assert.equal(count(sql, 'tenant-b'), 1);
  assert.equal((b.body as { tenant_id: string }).tenant_id, 'tenant-b');
});

test('keys expire after 24 hours', async () => {
  const { sql, ctx } = await setup();
  await post(ctx, 't1', 'k-exp', BODY);
  clock += 23 * 3600_000;
  assert.equal(String(hdr(await post(ctx, 't1', 'k-exp', BODY), 'idempotent-replayed')), 'true');
  assert.equal(count(sql), 1);
  clock += 2 * 3600_000;
  const fresh = await post(ctx, 't1', 'k-exp', BODY);
  assert.equal(fresh.status, 201);
  assert.notEqual(String(hdr(fresh, 'idempotent-replayed')), 'true');
  assert.equal(count(sql), 2);
});

test('invalid keys are rejected with 400', async () => {
  const { sql, ctx } = await setup();
  for (const k of ['', 'x'.repeat(256), 'bad\u0001key', 'café']) {
    const r = await post(ctx, 't1', k, BODY);
    assert.equal(r.status, 400, JSON.stringify(k));
  }
  assert.equal((await post(ctx, 't1', 'x'.repeat(255), BODY)).status, 201);
  assert.equal(count(sql), 1);
});
