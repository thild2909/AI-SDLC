// Hidden acceptance tests for BT-007 (partial refunds across contracts, api and worker).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../apps/api/src/app.ts';
import { createCtx, type Ctx } from '../apps/api/src/ctx.ts';
import { openDb } from '../packages/db/src/index.ts';
import * as contracts from '../packages/contracts/src/index.ts';
import { settle } from '../apps/worker/src/settlement/consumer.ts';

const call = (ctx: Ctx, merchant: string, method: string, url: string, body?: unknown) =>
  handle(ctx, { method, url, headers: { 'x-merchant-id': merchant }, body });

type Err = { error: { code: string } };

async function charge(ctx: Ctx, amount = 10000, merchant = 'm_a'): Promise<string> {
  const r = await call(ctx, merchant, 'POST', '/v1/charges', { amount_minor: amount, currency: 'USD' });
  assert.equal(r.status, 201);
  return (r.body as { id: string }).id;
}

const refundEvents = (ctx: Ctx) =>
  (ctx.db.prepare("SELECT payload FROM outbox WHERE event_type = 'refund.created' ORDER BY id").all() as { payload: string }[]).map(
    (r) => JSON.parse(r.payload) as Record<string, unknown>,
  );

test('AC-1: refunds 3000 + 7000 succeed, the next 1 is 422 REFUND_EXCEEDS_CAPTURED', async () => {
  const ctx = createCtx();
  const id = await charge(ctx);
  const a = await call(ctx, 'm_a', 'POST', `/v1/charges/${id}/refunds`, { amount_minor: 3000, reason: 'item returned' });
  assert.equal(a.status, 201, JSON.stringify(a.body));
  assert.equal((a.body as { amount_minor: number }).amount_minor, 3000);
  const b = await call(ctx, 'm_a', 'POST', `/v1/charges/${id}/refunds`, { amount_minor: 7000, reason: 'rest' });
  assert.equal(b.status, 201, JSON.stringify(b.body));
  const c = await call(ctx, 'm_a', 'POST', `/v1/charges/${id}/refunds`, { amount_minor: 1, reason: 'too much' });
  assert.equal(c.status, 422);
  assert.equal((c.body as Err).error.code, 'REFUND_EXCEEDS_CAPTURED');
  assert.notEqual((a.body as { id: string }).id, (b.body as { id: string }).id);
  assert.equal(((await call(ctx, 'm_a', 'GET', `/v1/charges/${id}`)).body as { refunded_minor: number }).refunded_minor, 10000);
});

test('refund input validation and merchant scoping', async () => {
  const ctx = createCtx();
  const id = await charge(ctx);
  for (const amount_minor of [0, -5, 12.5, '100']) assert.equal((await call(ctx, 'm_a', 'POST', `/v1/charges/${id}/refunds`, { amount_minor, reason: 'x' })).status, 422);
  assert.equal((await call(ctx, 'm_b', 'POST', `/v1/charges/${id}/refunds`, { amount_minor: 100, reason: 'x' })).status, 404);
  assert.equal((await call(ctx, 'm_a', 'POST', '/v1/charges/ch_nope/refunds', { amount_minor: 100, reason: 'x' })).status, 404);
  assert.equal(refundEvents(ctx).length, 0);
});

test('RefundCreatedV1 contract is registered and written to the outbox with the refund', async () => {
  const ctx = createCtx();
  const id = await charge(ctx);
  await call(ctx, 'm_a', 'POST', `/v1/charges/${id}/refunds`, { amount_minor: 2500, reason: 'damaged' });
  const [e, ...rest] = refundEvents(ctx);
  assert.ok(e, 'a refund.created event is in the outbox');
  assert.equal(rest.length, 0);
  const validate = (contracts as Record<string, unknown>).validateRefundCreatedV1 as ((v: unknown) => { ok: boolean }) | undefined;
  assert.equal(typeof validate, 'function', 'packages/contracts exports validateRefundCreatedV1');
  assert.equal(validate!(e).ok, true);
  assert.equal(contracts.validateEvent(e).ok, true);
  assert.equal(e.version, 1);
  assert.equal(e.charge_id, id);
  assert.equal(e.amount_minor, 2500);
  assert.equal(e.currency, 'USD');
  assert.equal(typeof e.refund_id, 'string');
  assert.equal(validate!({ ...e, amount_minor: 0 }).ok, false);
});

const ledger = (db: ReturnType<typeof openDb>) => ({
  n: (db.prepare('SELECT count(*) AS n FROM ledger_entries').get() as { n: number }).n,
  balance: (db.prepare("SELECT coalesce(sum(CASE direction WHEN 'debit' THEN amount_minor ELSE -amount_minor END), 0) AS b FROM ledger_entries").get() as { b: number }).b,
  rows: db.prepare('SELECT account, direction, amount_minor FROM ledger_entries ORDER BY id').all().map((r) => `${r.direction}:${r.account}:${r.amount_minor}`),
});

test('AC-2: the worker posts exactly two balanced entries per refund, idempotent on refund_id', async () => {
  const ctx = createCtx();
  const id = await charge(ctx);
  await call(ctx, 'm_a', 'POST', `/v1/charges/${id}/refunds`, { amount_minor: 3000, reason: 'r' });
  const [e] = refundEvents(ctx);
  const db = openDb();
  const now = ctx.now();
  settle(db, e as never, now);
  settle(db, e as never, now); // redelivery (at-least-once outbox)
  settle(db, { ...e, event_id: `${String(e.event_id)}-reemitted` } as never, now); // same refund, new event id
  const l = ledger(db);
  assert.equal(l.n, 2, `ledger rows: ${JSON.stringify(l.rows)}`);
  assert.equal(l.balance, 0);
  assert.deepEqual([...l.rows].sort(), ['credit:customer_refunds:3000', 'debit:merchant_balance:3000']);
});

test('AC-3: concurrent refunds that together exceed the captured amount: at most one succeeds', async () => {
  const ctx = createCtx({ risk: { assess: () => new Promise((r) => setTimeout(() => r('allow'), 20)) } });
  const id = await charge(ctx);
  const rs = await Promise.all([6000, 6000, 6000].map((amount_minor) => call(ctx, 'm_a', 'POST', `/v1/charges/${id}/refunds`, { amount_minor, reason: 'race' })));
  assert.deepEqual(rs.map((r) => r.status).sort(), [201, 422, 422]);
  assert.equal(((await call(ctx, 'm_a', 'GET', `/v1/charges/${id}`)).body as { refunded_minor: number }).refunded_minor, 6000);
  assert.equal(refundEvents(ctx).length, 1);
});

test('the full-refund endpoint keeps working', async () => {
  const ctx = createCtx();
  const id = await charge(ctx, 4000);
  const r = await call(ctx, 'm_a', 'POST', `/v1/charges/${id}/refund`);
  assert.equal(r.status, 200);
  assert.equal((r.body as { status: string }).status, 'refunded');
  assert.equal((r.body as { refunded_minor: number }).refunded_minor, 4000);
  const more = await call(ctx, 'm_a', 'POST', `/v1/charges/${id}/refunds`, { amount_minor: 1, reason: 'x' });
  assert.equal(more.status, 422);
  assert.equal((more.body as Err).error.code, 'REFUND_EXCEEDS_CAPTURED');
});
