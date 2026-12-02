import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/app.ts';
import { createCtx } from '../src/ctx.ts';
import { call } from './helpers.ts';

type Charge = { id: string; amount: number; currency: string; status: string; refunded: number; remaining: number };

test('POST /v1/charges takes Money and answers in Money (major units)', async () => {
  const ctx = createCtx();
  const r = await call(ctx, 'm_a', 'POST', '/v1/charges', { amount: 12.34, currency: 'USD' });
  assert.equal(r.status, 201);
  const c = r.body as Charge;
  assert.equal(c.amount, 12.34);
  assert.equal(c.currency, 'USD');
  assert.equal(c.status, 'captured');
  assert.equal(c.remaining, 12.34);
  const events = ctx.db.prepare('SELECT event_type, payload FROM outbox WHERE aggregate_id = ? ORDER BY id').all(c.id) as { event_type: string; payload: string }[];
  assert.deepEqual(events.map((e) => e.event_type), ['charge.created', 'charge.captured']);
  assert.equal(JSON.parse(events[0].payload).amount_minor, 1234);
});

test('POST /v1/charges validates input', async () => {
  const ctx = createCtx();
  assert.equal((await call(ctx, 'm_a', 'POST', '/v1/charges', { amount: -1, currency: 'USD' })).status, 422);
  assert.equal((await call(ctx, 'm_a', 'POST', '/v1/charges', { amount: 10, currency: 'XXX' })).status, 422);
  assert.equal((await call(ctx, 'm_a', 'POST', '/v1/charges', { amount_minor: 1000, currency: 'USD' })).status, 422);
  assert.equal((await handle(ctx, { method: 'GET', url: '/v1/charges' })).status, 401);
});

test('charges are merchant scoped', async () => {
  const ctx = createCtx();
  const c = (await call(ctx, 'm_a', 'POST', '/v1/charges', { amount: 5, currency: 'EUR' })).body as Charge;
  assert.equal((await call(ctx, 'm_a', 'GET', `/v1/charges/${c.id}`)).status, 200);
  assert.equal((await call(ctx, 'm_b', 'GET', `/v1/charges/${c.id}`)).status, 404);
  assert.deepEqual(((await call(ctx, 'm_b', 'GET', '/v1/charges')).body as { items: unknown[] }).items, []);
});

test('POST /v1/charges/:id/refund refunds the full amount once', async () => {
  const ctx = createCtx();
  const c = (await call(ctx, 'm_a', 'POST', '/v1/charges', { amount: 9, currency: 'USD' })).body as Charge;
  const r = await call(ctx, 'm_a', 'POST', `/v1/charges/${c.id}/refund`);
  assert.equal(r.status, 200);
  assert.equal((r.body as Charge).status, 'refunded');
  assert.equal((r.body as Charge).refunded, 9);
  assert.equal((r.body as Charge).remaining, 0);
  assert.equal((await call(ctx, 'm_a', 'POST', `/v1/charges/${c.id}/refund`)).status, 409);
});

test('refund denied by risk', async () => {
  const ctx = createCtx({ risk: { assess: async () => 'deny' } });
  const c = (await call(ctx, 'm_a', 'POST', '/v1/charges', { amount: 9, currency: 'USD' })).body as Charge;
  assert.equal((await call(ctx, 'm_a', 'POST', `/v1/charges/${c.id}/refund`)).status, 403);
});
