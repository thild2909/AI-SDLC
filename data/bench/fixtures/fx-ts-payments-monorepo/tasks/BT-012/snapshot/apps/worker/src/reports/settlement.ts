// Monthly settlement report per merchant, stored in settlement_reports and served by apps/api (v1 Money shape).
import type { Db } from '../../../../packages/db/src/index.ts';
import { money, type Money } from '../../../../packages/contracts/src/index.ts';

export interface SettlementReportV1 {
  period: string;
  gross: Money;
  refunds: Money;
  net: Money;
  charge_count: number;
}

interface Row { amount_minor: number; currency: string; refunded_minor: number }

export function buildSettlementReport(db: Db, merchantId: string, period: string): SettlementReportV1 | null {
  const rows = db
    .prepare('SELECT amount_minor, currency, refunded_minor FROM charges WHERE merchant_id = ? AND substr(created_at, 1, 7) = ? ORDER BY created_at, id')
    .all(merchantId, period) as unknown as Row[];
  if (rows.length === 0) return null;
  const currency = rows[0].currency;
  const gross = money(0, currency);
  const refunds = money(0, currency);
  for (const r of rows) {
    const charged = money(r.amount_minor / 100, r.currency);
    const refunded = money(r.refunded_minor / 100, r.currency);
    gross.amount += charged.amount;
    refunds.amount += refunded.amount;
  }
  return { period, gross, refunds, net: money(gross.amount - refunds.amount, currency), charge_count: rows.length };
}

/** (Re)generates the report of every merchant with charges in the period; returns the number of reports written. */
export function generateSettlementReports(db: Db, period: string, now: number): number {
  const merchants = db
    .prepare('SELECT DISTINCT merchant_id FROM charges WHERE substr(created_at, 1, 7) = ? ORDER BY merchant_id')
    .all(period) as { merchant_id: string }[];
  const upsert = db.prepare(
    'INSERT INTO settlement_reports (merchant_id, period, body, generated_at) VALUES (?, ?, ?, ?) ON CONFLICT (merchant_id, period) DO UPDATE SET body = excluded.body, generated_at = excluded.generated_at',
  );
  let n = 0;
  for (const { merchant_id } of merchants) {
    const report = buildSettlementReport(db, merchant_id, period);
    if (!report) continue;
    upsert.run(merchant_id, period, JSON.stringify(report), now);
    n++;
  }
  return n;
}
