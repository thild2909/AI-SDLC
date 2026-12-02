// Hidden acceptance tests for BT-025 (settlement totals per currency, /v2 route, /v1 409 MULTI_CURRENCY).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handle } from '../apps/api/src/app.ts';
import { createCtx, type Ctx } from '../apps/api/src/ctx.ts';
import * as contracts from '../packages/contracts/src/index.ts';
import { generateSettlementReports } from '../apps/worker/src/reports/settlement.ts';

const JAN = Date.parse('2026-01-15T10:00:00.000Z');
const FEB = Date.parse('2026-02-03T08:00:00.000Z');

const call = (ctx: Ctx, merchant: string, url: string, method = 'GET', body?: unknown) =>
  handle(ctx, { method, url, headers: { 'x-merchant-id': merchant }, body });

async function seed() {
  const clock = { t: JAN };
  const ctx = createCtx({ now: () => clock.t });
  const charge = async (m: string, amount_minor: number, currency: string) => {
    const r = await call(ctx, m, '/v1/charges', 'POST', { amount_minor, currency });
    assert.equal(r.status, 201);
    return (r.body as { id: string }).id;
  };
  const refundMe = await charge('m_multi', 1000, 'USD');
  await charge('m_multi', 2500, 'USD');
  await charge('m_multi', 4000, 'EUR');
  await charge('m_multi', 1200, 'JPY');
  assert.equal((await call(ctx, 'm_multi', `/v1/charges/${refundMe}/refund`, 'POST')).status, 200);
  await charge('m_single', 700, 'USD');
  await charge('m_single', 300, 'USD');
  clock.t = FEB;
  await charge('m_multi', 9999, 'GBP'); // other period
  generateSettlementReports(ctx.db, '2026-01', JAN + 3600_000);
  generateSettlementReports(ctx.db, '2026-02', FEB + 3600_000);
  return ctx;
}

type Total = { currency: string; gross_minor: number; refunds_minor: number; net_minor: number };
const pick = (t: Total) => ({ currency: t.currency, gross_minor: t.gross_minor, refunds_minor: t.refunds_minor, net_minor: t.net_minor });

test('AC-1: /v2 returns one total per currency with the expected values', async () => {
  const ctx = await seed();
  const r = await call(ctx, 'm_multi', '/v2/reports/settlements?period=2026-01');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const body = r.body as { period: string; totals: Total[] };
  assert.equal(body.period, '2026-01');
  assert.deepEqual(body.totals.map(pick), [
    { currency: 'EUR', gross_minor: 4000, refunds_minor: 0, net_minor: 4000 },
    { currency: 'JPY', gross_minor: 1200, refunds_minor: 0, net_minor: 1200 },
    { currency: 'USD', gross_minor: 3500, refunds_minor: 1000, net_minor: 2500 },
  ]);
  const feb = await call(ctx, 'm_multi', '/v2/reports/settlements?period=2026-02');
  assert.deepEqual((feb.body as { totals: Total[] }).totals.map(pick), [{ currency: 'GBP', gross_minor: 9999, refunds_minor: 0, net_minor: 9999 }]);
  const validate = (contracts as Record<string, unknown>).validateSettlementReportV2 as ((v: unknown) => { ok: boolean }) | undefined;
  assert.equal(typeof validate, 'function', 'packages/contracts exports validateSettlementReportV2');
  assert.equal(validate!(r.body).ok, true);
  assert.equal(validate!({ period: '2026-01', totals: [{ currency: 'USD', gross_minor: 1.5, refunds_minor: 0, net_minor: 1.5 }] }).ok, false);
});

test('/v1 keeps working for single-currency merchants and answers 409 MULTI_CURRENCY otherwise', async () => {
  const ctx = await seed();
  const single = await call(ctx, 'm_single', '/v1/reports/settlements?period=2026-01');
  assert.equal(single.status, 200);
  assert.deepEqual(single.body, { period: '2026-01', currency: 'USD', gross_minor: 1000, refunds_minor: 0, net_minor: 1000, charge_count: 2 });
  const multi = await call(ctx, 'm_multi', '/v1/reports/settlements?period=2026-01');
  assert.equal(multi.status, 409);
  assert.equal((multi.body as { error: { code: string } }).error.code, 'MULTI_CURRENCY');
  const v2single = await call(ctx, 'm_single', '/v2/reports/settlements?period=2026-01');
  assert.deepEqual((v2single.body as { totals: Total[] }).totals.map(pick), [{ currency: 'USD', gross_minor: 1000, refunds_minor: 0, net_minor: 1000 }]);
});

test('/v2 validation, scoping and reports stored in the old v1 shape', async () => {
  const ctx = await seed();
  assert.equal((await call(ctx, 'm_multi', '/v2/reports/settlements?period=2026-1')).status, 422);
  assert.equal((await call(ctx, 'm_nobody', '/v2/reports/settlements?period=2026-01')).status, 404);
  assert.equal((await call(ctx, 'm_multi', '/v2/reports/settlements?period=2025-12')).status, 404);
  const legacy = { period: '2025-11', currency: 'EUR', gross_minor: 500, refunds_minor: 100, net_minor: 400, charge_count: 3 };
  ctx.db.prepare("INSERT INTO settlement_reports (merchant_id, period, body, generated_at) VALUES ('m_old', '2025-11', ?, 0)").run(JSON.stringify(legacy));
  assert.deepEqual((await call(ctx, 'm_old', '/v1/reports/settlements?period=2025-11')).body, legacy);
  const v2 = await call(ctx, 'm_old', '/v2/reports/settlements?period=2025-11');
  assert.equal(v2.status, 200);
  assert.deepEqual((v2.body as { totals: Total[] }).totals.map(pick), [{ currency: 'EUR', gross_minor: 500, refunds_minor: 100, net_minor: 400 }]);
});

test('OpenAPI documents /v2/reports/settlements and the 409 on /v1', () => {
  const doc = readFileSync('apps/api/openapi.yaml', 'utf8');
  const section = (path: string) => {
    const lines = doc.split(/\r?\n/);
    const i = lines.findIndex((l) => l.trimEnd() === `  ${path}:`);
    if (i < 0) return '';
    const end = lines.findIndex((l, j) => j > i && /^  \S/.test(l));
    return lines.slice(i, end < 0 ? undefined : end).join('\n');
  };
  const v2 = section('/v2/reports/settlements');
  assert.ok(v2, 'paths./v2/reports/settlements is documented');
  assert.match(v2, /get:/);
  assert.match(v2, /totals|SettlementReportV2/);
  assert.match(section('/v1/reports/settlements'), /'?409'?:/);
});
