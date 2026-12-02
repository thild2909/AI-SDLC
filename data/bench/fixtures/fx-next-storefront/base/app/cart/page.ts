import type { PageProps } from '../../lib/router.ts';
import { getCartId, getCartLines } from '../../lib/cart/cart.ts';
import { computeTotals } from '../../lib/cart/totals.ts';
import { formatPrice } from '../../lib/format.ts';
import { esc } from '../../lib/html.ts';

export default function CartPage({ request }: PageProps): string {
  const lines = getCartLines(getCartId(request));
  if (lines.length === 0) return `<h1>Your cart</h1><p>Your cart is empty. <a href="/">Continue shopping</a></p>`;
  const t = computeTotals(lines);
  return `<h1>Your cart</h1>
<table class="cart-table">
  <thead><tr><th scope="col">Product</th><th scope="col">Qty</th><th scope="col">Price</th></tr></thead>
  <tbody>${lines.map((l) => `<tr><td>${esc(l.name)}</td><td>${l.qty}</td><td>${formatPrice(l.unit_cents * l.qty)}</td></tr>`).join('')}</tbody>
</table>
<section class="order-summary" aria-labelledby="summary-title">
  <h2 id="summary-title">Order summary</h2>
  <dl>
    <dt>Subtotal</dt><dd data-testid="subtotal">${formatPrice(t.subtotal_cents)}</dd>
    <dt>Shipping</dt><dd data-testid="shipping">${formatPrice(t.shipping_cents)}</dd>
    <dt>Total before tax</dt><dd data-testid="order-total">${formatPrice(t.total_cents)}</dd>
  </dl>
  <a class="btn btn-primary" href="/checkout">Go to checkout</a>
</section>`;
}
