import { addItem, cartCookie, createCart, getCartId, getCartLines } from '../../../lib/cart/cart.ts';
import { computeTotals } from '../../../lib/cart/totals.ts';
import { getProduct } from '../../../lib/db/products.ts';

export async function GET(request: Request): Promise<Response> {
  const lines = getCartLines(getCartId(request));
  return Response.json({ items: lines, totals: computeTotals(lines) });
}

/** POST {productId, qty?} — creates the cart (cookie `cart`) on first use. */
export async function POST(request: Request): Promise<Response> {
  const body = (await request.json().catch(() => null)) as { productId?: unknown; qty?: unknown } | null;
  const productId = typeof body?.productId === 'string' ? body.productId : '';
  const qty = body?.qty === undefined ? 1 : Number(body.qty);
  if (!Number.isInteger(qty) || qty < 1 || qty > 99) return Response.json({ error: 'invalid_qty' }, { status: 400 });
  if (!getProduct(productId)) return Response.json({ error: 'product_not_found' }, { status: 404 });
  let cartId = getCartId(request);
  const headers: Record<string, string> = {};
  if (!cartId) {
    cartId = createCart();
    headers['set-cookie'] = cartCookie(cartId);
  }
  addItem(cartId, productId, qty);
  const lines = getCartLines(cartId);
  return Response.json({ items: lines, totals: computeTotals(lines) }, { status: 201, headers });
}
