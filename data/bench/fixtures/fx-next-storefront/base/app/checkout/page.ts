import type { PageProps } from '../../lib/router.ts';
import { CheckoutForm } from '../../components/checkout/CheckoutForm.ts';

export default function CheckoutPage(_props: PageProps): string {
  return `<h1>Checkout</h1>\n${CheckoutForm({ values: {}, errors: {} })}`;
}
