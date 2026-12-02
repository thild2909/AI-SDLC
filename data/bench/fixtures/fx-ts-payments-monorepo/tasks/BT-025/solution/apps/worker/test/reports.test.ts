import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../../../packages/db/src/index.ts';
import { buildSettlementReport, generateSettlementReports } from '../src/reports/settlement.ts';
import { T0, insertCharge } from './helpers.ts';

test('report groups the period charges of one merchant by currency', () => {
  const db = openDb();
  insertCharge(db, { id: 'ch_1', merchant: 'm_a', amount_minor: 1000, currency: 'USD' });
  insertCharge(db, { id: 'ch_2', merchant: 'm_a', amount_minor: 2500, currency: 'USD', refunded_minor: 2500 });
  insertCharge(db, { id: 'ch_5', merchant: 'm_a', amount_minor: 4000, currency: 'EUR' });
  insertCharge(db, { id: 'ch_3', merchant: 'm_a', amount_minor: 999, currency: 'USD', created_at: '2026-02-01T00:00:00.000Z' });
  insertCharge(db, { id: 'ch_4', merchant: 'm_b', amount_minor: 40, currency: 'USD' });
  assert.deepEqual(buildSettlementReport(db, 'm_a', '2026-01'), {
    period: '2026-01',
    totals: [
      { currency: 'EUR', gross_minor: 4000, refunds_minor: 0, net_minor: 4000, charge_count: 1 },
      { currency: 'USD', gross_minor: 3500, refunds_minor: 2500, net_minor: 1000, charge_count: 2 },
    ],
  });
  assert.equal(buildSettlementReport(db, 'm_c', '2026-01'), null);
  assert.equal(generateSettlementReports(db, '2026-01', T0), 2);
  const stored = db.prepare("SELECT body FROM settlement_reports WHERE merchant_id = 'm_b'").get() as { body: string };
  assert.equal(JSON.parse(stored.body).totals[0].gross_minor, 40);
});
