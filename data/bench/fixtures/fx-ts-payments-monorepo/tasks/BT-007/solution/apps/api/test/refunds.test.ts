import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCtx } from '../src/ctx.ts';
import { call } from './helpers.ts';

test('partial refunds up to the captured amount', async () => {
  const ctx = createCtx();
  const id = ((await call(ctx, 'm_a', 'POST', '/v1/charges', { amount_minor: 10000, currency: 'USD' })).body as { id: string }).id;
  assert.equal((await call(ctx, 'm_a', 'POST', `/v1/charges/${id}/refunds`, { amount_minor: 3000, reason: 'a' })).status, 201);
  assert.equal((await call(ctx, 'm_a', 'POST', `/v1/charges/${id}/refunds`, { amount_minor: 7000, reason: 'b' })).status, 201);
  const r = await call(ctx, 'm_a', 'POST', `/v1/charges/${id}/refunds`, { amount_minor: 1, reason: 'c' });
  assert.equal(r.status, 422);
  assert.equal((r.body as { error: { code: string } }).error.code, 'REFUND_EXCEEDS_CAPTURED');
  const types = (ctx.db.prepare('SELECT event_type FROM outbox ORDER BY id').all() as { event_type: string }[]).map((e) => e.event_type);
  assert.deepEqual(types, ['charge.created', 'charge.captured', 'refund.created', 'refund.created', 'charge.refunded']);
});

test('concurrent refunds cannot over-refund', async () => {
  const ctx = createCtx({ risk: { assess: () => new Promise((r) => setTimeout(() => r('allow'), 5)) } });
  const id = ((await call(ctx, 'm_a', 'POST', '/v1/charges', { amount_minor: 10000, currency: 'USD' })).body as { id: string }).id;
  const rs = await Promise.all([call(ctx, 'm_a', 'POST', `/v1/charges/${id}/refunds`, { amount_minor: 6000 }), call(ctx, 'm_a', 'POST', `/v1/charges/${id}/refunds`, { amount_minor: 6000 })]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [201, 422]);
});
