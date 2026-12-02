// Monthly settlement report per merchant, grouped by currency (stored body: internal format below), served by
// apps/api as /v2 (all currencies) and /v1 (single-currency merchants only).
import type { Db } from '../../../../packages/db/src/index.ts';

export interface StoredTotal {
  currency: string;
  gross_minor: number;
  refunds_minor: number;
  net_minor: number;
  charge_count: number;
}

/** Stored in settlement_reports.body. */
export interface StoredSettlementReport {
  period: string;
  totals: StoredTotal[];
}

interface Row { currency: string; gross: number; refunds: number; n: number }

export function buildSettlementReport(db: Db, merchantId: string, period: string): StoredSettlementReport | null {
  const rows = db
    .prepare(
      `SELECT currency, sum(amount_minor) AS gross, sum(refunded_minor) AS refunds, count(*) AS n
         FROM charges WHERE merchant_id = ? AND substr(created_at, 1, 7) = ?
        GROUP BY currency ORDER BY currency`,
    )
    .all(merchantId, period) as unknown as Row[];
  if (rows.length === 0) return null;
  return {
    period,
    totals: rows.map((r) => ({ currency: r.currency, gross_minor: r.gross, refunds_minor: r.refunds, net_minor: r.gross - r.refunds, charge_count: r.n })),
  };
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
