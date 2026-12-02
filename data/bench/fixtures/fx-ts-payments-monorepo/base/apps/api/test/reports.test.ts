import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCtx } from '../src/ctx.ts';
import { call } from './helpers.ts';

test('GET /v1/reports/settlements serves the stored report of the merchant', async () => {
  const ctx = createCtx();
  const body = { period: '2026-01', currency: 'USD', gross_minor: 1000, refunds_minor: 0, net_minor: 1000, charge_count: 1 };
  ctx.db.prepare('INSERT INTO settlement_reports (merchant_id, period, body, generated_at) VALUES (?, ?, ?, 0)').run('m_a', '2026-01', JSON.stringify(body));
  const r = await call(ctx, 'm_a', 'GET', '/v1/reports/settlements?period=2026-01');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, body);
  assert.equal((await call(ctx, 'm_b', 'GET', '/v1/reports/settlements?period=2026-01')).status, 404);
  assert.equal((await call(ctx, 'm_a', 'GET', '/v1/reports/settlements?period=2026-13')).status, 422);
});
