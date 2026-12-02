import { esc } from '../../lib/html.ts';
import { FIELD_LABELS, type CheckoutErrors, type CheckoutField, type CheckoutValues } from '../../lib/checkout/validate.ts';
import { CardExpiry } from './CardExpiry.ts';
import { StepIndicator } from './StepIndicator.ts';

interface FieldSpec {
  name: CheckoutField;
  type: string;
  tabindex?: number;
}

const CONTACT: FieldSpec[] = [
  { name: 'name', type: 'text' },
  { name: 'email', type: 'email' },
  { name: 'address', type: 'text' },
  { name: 'city', type: 'text' },
  { name: 'postal_code', type: 'text' },
];
const PAYMENT: FieldSpec[] = [{ name: 'card_number', type: 'text', tabindex: 1 }];
const CVC: FieldSpec = { name: 'cvc', type: 'text' };

function input(f: FieldSpec, values: CheckoutValues, errors: CheckoutErrors): string {
  const err = errors[f.name];
  return `<div class="field">
    <input class="input${err ? ' input--error' : ''}" name="${f.name}" type="${f.type}" placeholder="${FIELD_LABELS[f.name]}" value="${esc(values[f.name] ?? '')}"${f.tabindex ? ` tabindex="${f.tabindex}"` : ''}>
    ${err ? `<div class="field-error">${esc(err)}</div>` : ''}
  </div>`;
}

export function CheckoutForm({ values, errors }: { values: CheckoutValues; errors: CheckoutErrors }): string {
  return `${StepIndicator({ current: 'Details' })}
<form class="checkout-form" method="post" action="/api/checkout" novalidate>
  <fieldset>
    <legend>Contact and delivery</legend>
    ${CONTACT.map((f) => input(f, values, errors)).join('\n    ')}
  </fieldset>
  <fieldset>
    <legend>Payment</legend>
    ${PAYMENT.map((f) => input(f, values, errors)).join('\n    ')}
    ${CardExpiry({ values, errors })}
    ${input(CVC, values, errors)}
  </fieldset>
  <div class="btn btn-primary" onclick="this.closest('form').submit()">Place order</div>
</form>`;
}
