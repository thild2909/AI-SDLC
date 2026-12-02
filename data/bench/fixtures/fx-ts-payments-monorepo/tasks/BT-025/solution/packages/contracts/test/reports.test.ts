import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateSettlementReportV1, validateSettlementReportV2 } from '../src/index.ts';

test('settlement report contracts', () => {
  assert.equal(validateSettlementReportV2({ period: '2026-01', totals: [{ currency: 'USD', gross_minor: 10, refunds_minor: 0, net_minor: 10 }] }).ok, true);
  assert.equal(validateSettlementReportV2({ period: '2026-13', totals: [] }).ok, false);
  assert.equal(validateSettlementReportV1({ period: '2026-01', currency: 'USD', gross_minor: 1, refunds_minor: 0, net_minor: 1, charge_count: 1 }).ok, true);
});
