import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/app.ts';
import { createCtx } from '../src/ctx.ts';
import { call } from './helpers.ts';

type Charge = { id: string; amount_minor: number; currency: string; status: string; refunded_minor: number };

test('POST /v1/charges creates a captured charge and two outbox events in one transaction', async () => {
  const ctx = createCtx();
  const r = await call(ctx, 'm_a', 'POST', '/v1/charges', { amount_minor: 1250, currency: 'USD' });
  assert.equal(r.status, 201);
  const c = r.body as Charge;
  assert.equal(c.amount_minor, 1250);
  assert.equal(c.status, 'captured');
  const events = ctx.db.prepare('SELECT event_type FROM outbox WHERE aggregate_id = ? ORDER BY id').all(c.id) as { event_type: string }[];
  assert.deepEqual(events.map((e) => e.event_type), ['charge.created', 'charge.captured']);
});

test('POST /v1/charges validates input', async () => {
  const ctx = createCtx();
  assert.equal((await call(ctx, 'm_a', 'POST', '/v1/charges', { amount_minor: 12.5, currency: 'USD' })).status, 422);
  assert.equal((await call(ctx, 'm_a', 'POST', '/v1/charges', { amount_minor: 100, currency: 'XXX' })).status, 422);
  assert.equal((await handle(ctx, { method: 'GET', url: '/v1/charges' })).status, 401);
});

test('charges are merchant scoped', async () => {
  const ctx = createCtx();
  const c = (await call(ctx, 'm_a', 'POST', '/v1/charges', { amount_minor: 500, currency: 'EUR' })).body as Charge;
  assert.equal((await call(ctx, 'm_a', 'GET', `/v1/charges/${c.id}`)).status, 200);
  assert.equal((await call(ctx, 'm_b', 'GET', `/v1/charges/${c.id}`)).status, 404);
  assert.deepEqual(((await call(ctx, 'm_b', 'GET', '/v1/charges')).body as { items: unknown[] }).items, []);
});

test('POST /v1/charges/:id/refund refunds the full captured amount once', async () => {
  const ctx = createCtx();
  const c = (await call(ctx, 'm_a', 'POST', '/v1/charges', { amount_minor: 900, currency: 'USD' })).body as Charge;
  const r = await call(ctx, 'm_a', 'POST', `/v1/charges/${c.id}/refund`);
  assert.equal(r.status, 200);
  assert.equal((r.body as Charge).status, 'refunded');
  assert.equal((r.body as Charge).refunded_minor, 900);
  assert.equal((await call(ctx, 'm_a', 'POST', `/v1/charges/${c.id}/refund`)).status, 409);
  const n = ctx.db.prepare("SELECT count(*) AS n FROM outbox WHERE event_type = 'charge.refunded'").get() as { n: number };
  assert.equal(n.n, 1);
});

test('refund denied by risk', async () => {
  const ctx = createCtx({ risk: { assess: async () => 'deny' } });
  const c = (await call(ctx, 'm_a', 'POST', '/v1/charges', { amount_minor: 900, currency: 'USD' })).body as Charge;
  assert.equal((await call(ctx, 'm_a', 'POST', `/v1/charges/${c.id}/refund`)).status, 403);
});
