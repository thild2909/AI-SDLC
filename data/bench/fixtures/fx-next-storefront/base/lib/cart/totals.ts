export const SHIPPING_CENTS = 500;

export interface CartLine {
  product_id: string;
  name: string;
  unit_cents: number;
  qty: number;
}

export interface Totals {
  subtotal_cents: number;
  shipping_cents: number;
  /** total before tax */
  total_cents: number;
}

export function computeTotals(lines: CartLine[]): Totals {
  const subtotal = lines.reduce((s, l) => s + l.unit_cents * l.qty, 0);
  const shipping = subtotal > 0 ? SHIPPING_CENTS : 0;
  return { subtotal_cents: subtotal, shipping_cents: shipping, total_cents: subtotal + shipping };
}
