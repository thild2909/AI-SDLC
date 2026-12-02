import { discountCents, type DiscountCode } from '../discounts/discounts.ts';

export const SHIPPING_CENTS = 500;

export interface CartLine {
  product_id: string;
  name: string;
  unit_cents: number;
  qty: number;
}

export interface Totals {
  subtotal_cents: number;
  discount_cents: number;
  discount_code: string | null;
  shipping_cents: number;
  /** total before tax = subtotal - discount + shipping */
  total_cents: number;
}

export function computeTotals(lines: CartLine[], discount: DiscountCode | null = null): Totals {
  const subtotal = lines.reduce((s, l) => s + l.unit_cents * l.qty, 0);
  const shipping = subtotal > 0 ? SHIPPING_CENTS : 0;
  const off = discount ? discountCents(discount, subtotal) : 0;
  return {
    subtotal_cents: subtotal,
    discount_cents: off,
    discount_code: discount && off > 0 ? discount.code : null,
    shipping_cents: shipping,
    total_cents: subtotal - off + shipping,
  };
}
