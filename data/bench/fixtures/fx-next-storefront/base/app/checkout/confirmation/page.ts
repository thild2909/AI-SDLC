import type { PageProps } from '../../../lib/router.ts';

export default function ConfirmationPage(_props: PageProps): string {
  return `<h1>Thank you!</h1><p>Your order has been placed. A receipt is on its way.</p>`;
}
