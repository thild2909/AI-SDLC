import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCtx } from '../src/ctx.ts';
import { call } from './helpers.ts';

test('webhook endpoint CRUD hides the secret and is merchant scoped', async () => {
  const ctx = createCtx({ resolveHost: async () => ['93.184.216.34'] });
  const r = await call(ctx, 'm_a', 'POST', '/v1/webhook-endpoints', { url: 'https://hooks.example/x', events: ['charge.captured'] });
  assert.equal(r.status, 201);
  const { id, secret } = r.body as { id: string; secret: string };
  assert.match(secret, /^whsec_[0-9a-f]{64}$/);
  const g = await call(ctx, 'm_a', 'GET', `/v1/webhook-endpoints/${id}`);
  assert.equal(g.status, 200);
  assert.ok(!JSON.stringify(g.body).includes(secret));
  assert.equal((await call(ctx, 'm_b', 'GET', `/v1/webhook-endpoints/${id}`)).status, 404);
  assert.equal((await call(ctx, 'm_a', 'DELETE', `/v1/webhook-endpoints/${id}`)).status, 204);
  assert.equal((await call(ctx, 'm_a', 'GET', `/v1/webhook-endpoints/${id}`)).status, 404);
});

test('rejects http and private destinations', async () => {
  const ctx = createCtx({ resolveHost: async () => ['10.0.0.1'] });
  assert.equal((await call(ctx, 'm_a', 'POST', '/v1/webhook-endpoints', { url: 'http://hooks.example/x', events: ['charge.captured'] })).status, 422);
  assert.equal((await call(ctx, 'm_a', 'POST', '/v1/webhook-endpoints', { url: 'https://hooks.example/x', events: ['charge.captured'] })).status, 422);
  assert.equal((await call(ctx, 'm_a', 'POST', '/v1/webhook-endpoints', { url: 'https://169.254.169.254/x', events: ['charge.captured'] })).status, 422);
});
