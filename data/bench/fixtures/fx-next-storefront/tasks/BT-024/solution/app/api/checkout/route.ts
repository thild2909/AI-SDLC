import { CHECKOUT_FIELDS, validateCheckout, type CheckoutValues } from '../../../lib/checkout/validate.ts';
import { CheckoutForm } from '../../../components/checkout/CheckoutForm.ts';
import { htmlResponse, renderDocument } from '../../../lib/router.ts';
import { getCartId } from '../../../lib/cart/cart.ts';
import { cartDiscount, clearCartDiscount, redeem } from '../../../lib/discounts/discounts.ts';

/** The checkout form posts here (application/x-www-form-urlencoded). 422 re-renders the form with errors. */
export async function POST(request: Request): Promise<Response> {
  const form = await request.formData();
  const values: CheckoutValues = {};
  for (const k of CHECKOUT_FIELDS) {
    const v = form.get(k);
    if (typeof v === 'string') values[k] = v;
  }
  const errors = validateCheckout(values);
  if (Object.keys(errors).length > 0) {
    const html = await renderDocument(request, `<h1>Checkout</h1>\n${CheckoutForm({ values, errors })}`);
    return htmlResponse(html, 422);
  }
  const cartId = getCartId(request);
  const discount = cartDiscount(cartId);
  if (cartId && discount) {
    redeem(discount.code);
    clearCartDiscount(cartId);
  }
  return new Response(null, { status: 303, headers: { location: '/checkout/confirmation' } });
}
