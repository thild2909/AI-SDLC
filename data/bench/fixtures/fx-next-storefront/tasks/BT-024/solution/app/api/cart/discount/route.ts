import { getCartId } from '../../../../lib/cart/cart.ts';
import { checkCode, clearCartDiscount, setCartDiscount } from '../../../../lib/discounts/discounts.ts';

/** POST {code} (JSON) or a form field `code`: apply a coupon to the cart, replacing any previous one. */
export async function POST(request: Request): Promise<Response> {
  const isForm = (request.headers.get('content-type') ?? '').includes('form');
  let code = '';
  if (isForm) code = String((await request.formData()).get('code') ?? '');
  else {
    const body = (await request.json().catch(() => null)) as { code?: unknown } | null;
    code = typeof body?.code === 'string' ? body.code : '';
  }
  const cartId = getCartId(request);
  const result = !cartId ? { ok: false as const, error: 'Your cart is empty.' } : checkCode(code);
  if (isForm) {
    const location = result.ok ? '/cart' : `/cart?discount_error=${encodeURIComponent(result.error)}`;
    if (result.ok && cartId) setCartDiscount(cartId, result.code.code);
    return new Response(null, { status: 303, headers: { location } });
  }
  if (!result.ok) return Response.json({ error: result.error }, { status: 422 });
  setCartDiscount(cartId as string, result.code.code);
  return Response.json({ code: result.code.code });
}

export async function DELETE(request: Request): Promise<Response> {
  const cartId = getCartId(request);
  if (cartId) clearCartDiscount(cartId);
  return new Response(null, { status: 204 });
}
