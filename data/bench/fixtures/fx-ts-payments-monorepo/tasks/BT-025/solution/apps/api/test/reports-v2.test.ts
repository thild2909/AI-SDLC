import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCtx } from '../src/ctx.ts';
import { call } from './helpers.ts';

test('/v2 per currency, /v1 409 MULTI_CURRENCY', async () => {
  const ctx = createCtx();
  const body = { period: '2026-01', totals: [
    { currency: 'USD', gross_minor: 10, refunds_minor: 0, net_minor: 10, charge_count: 1 },
    { currency: 'EUR', gross_minor: 20, refunds_minor: 5, net_minor: 15, charge_count: 2 },
  ] };
  ctx.db.prepare("INSERT INTO settlement_reports (merchant_id, period, body, generated_at) VALUES ('m_a', '2026-01', ?, 0)").run(JSON.stringify(body));
  const v2 = await call(ctx, 'm_a', 'GET', '/v2/reports/settlements?period=2026-01');
  assert.deepEqual(v2.body, { period: '2026-01', totals: [
    { currency: 'EUR', gross_minor: 20, refunds_minor: 5, net_minor: 15 },
    { currency: 'USD', gross_minor: 10, refunds_minor: 0, net_minor: 10 },
  ] });
  const v1 = await call(ctx, 'm_a', 'GET', '/v1/reports/settlements?period=2026-01');
  assert.equal(v1.status, 409);
  assert.equal((v1.body as { error: { code: string } }).error.code, 'MULTI_CURRENCY');
});
