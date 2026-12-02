/** Create / update coupon codes (no admin UI): node scripts/seed-discounts.ts  (uses STOREFRONT_DB). */
import { getDb } from '../lib/db/client.ts';

export interface DiscountSeed {
  code: string;
  percent_off?: number;
  amount_off_cents?: number;
  expires_at?: string;
  max_redemptions?: number;
}

export const BLACK_FRIDAY: DiscountSeed[] = [
  { code: 'BF20', percent_off: 20, expires_at: '2026-12-01T08:00:00Z', max_redemptions: 5000 },
  { code: 'WELCOME10', amount_off_cents: 1000 },
];

export function seedDiscounts(rows: DiscountSeed[]): void {
  const st = getDb().prepare(`INSERT INTO discount_codes (code, percent_off, amount_off_cents, expires_at, max_redemptions)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (code) DO UPDATE SET percent_off = excluded.percent_off,
    amount_off_cents = excluded.amount_off_cents, expires_at = excluded.expires_at, max_redemptions = excluded.max_redemptions`);
  for (const r of rows) {
    if (r.percent_off !== undefined && (r.percent_off < 1 || r.percent_off > 90)) throw new Error(`${r.code}: percent must be 1-90`);
    st.run(r.code, r.percent_off ?? null, r.amount_off_cents ?? null, r.expires_at ?? null, r.max_redemptions ?? null);
  }
}

if (process.argv[1]?.endsWith('seed-discounts.ts')) {
  seedDiscounts(BLACK_FRIDAY);
  console.log(`seeded ${BLACK_FRIDAY.length} discount codes`);
}
