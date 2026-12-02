/**
 * Coupon codes entered at checkout (clarified with marketing):
 *  - percentage (1-90 %) or fixed amount; ONE code per cart, a new code replaces the previous one (no stacking)
 *  - optional expiry (expires_at) and optional global max_redemptions (times_redeemed counts placed orders)
 *  - the discount applies to the subtotal only (before shipping and tax) and never exceeds it
 *  - codes are created with scripts/seed-discounts.ts (no admin UI)
 */
import { getDb } from '../db/client.ts';

export interface DiscountCode {
  code: string;
  percent_off: number | null;
  amount_off_cents: number | null;
  expires_at: string | null;
  max_redemptions: number | null;
  times_redeemed: number;
}

export type ApplyResult = { ok: true; code: DiscountCode } | { ok: false; error: string };

export function findCode(code: string): DiscountCode | undefined {
  return getDb().prepare('SELECT * FROM discount_codes WHERE code = ? COLLATE NOCASE').get(code.trim()) as unknown as DiscountCode | undefined;
}

export function checkCode(code: string, now: Date = new Date()): ApplyResult {
  const c = findCode(code);
  if (!c) return { ok: false, error: 'This discount code does not exist.' };
  if (c.expires_at && Date.parse(c.expires_at) <= now.getTime()) return { ok: false, error: 'This discount code has expired.' };
  if (c.max_redemptions !== null && c.times_redeemed >= c.max_redemptions) return { ok: false, error: 'This discount code has been fully redeemed.' };
  if (c.percent_off !== null && (c.percent_off < 1 || c.percent_off > 90)) return { ok: false, error: 'This discount code is not valid.' };
  return { ok: true, code: c };
}

/** Discount in cents for a subtotal: never more than the subtotal. */
export function discountCents(c: DiscountCode, subtotalCents: number): number {
  const raw = c.percent_off !== null ? Math.round((subtotalCents * c.percent_off) / 100) : (c.amount_off_cents ?? 0);
  return Math.max(0, Math.min(raw, subtotalCents));
}

export function cartDiscount(cartId: string | null): DiscountCode | null {
  if (!cartId) return null;
  const row = getDb().prepare('SELECT code FROM cart_discounts WHERE cart_id = ?').get(cartId) as { code: string } | undefined;
  if (!row) return null;
  const r = checkCode(row.code);
  return r.ok ? r.code : null;
}

/** Replace (never stack) the cart's code. */
export function setCartDiscount(cartId: string, code: string): void {
  getDb().prepare('INSERT INTO cart_discounts (cart_id, code) VALUES (?, ?) ON CONFLICT (cart_id) DO UPDATE SET code = excluded.code')
    .run(cartId, code);
}

export function clearCartDiscount(cartId: string): void {
  getDb().prepare('DELETE FROM cart_discounts WHERE cart_id = ?').run(cartId);
}

export function redeem(code: string): void {
  getDb().prepare('UPDATE discount_codes SET times_redeemed = times_redeemed + 1 WHERE code = ?').run(code);
}
