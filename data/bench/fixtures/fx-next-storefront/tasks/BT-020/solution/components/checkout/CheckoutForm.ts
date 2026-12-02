import { esc } from '../../lib/html.ts';
import { FIELD_LABELS, type CheckoutErrors, type CheckoutField, type CheckoutValues } from '../../lib/checkout/validate.ts';
import { CardExpiry } from './CardExpiry.ts';
import { StepIndicator } from './StepIndicator.ts';

interface FieldSpec {
  name: CheckoutField;
  type: string;
  autocomplete: string;
  hint?: string;
  inputmode?: string;
}

const CONTACT: FieldSpec[] = [
  { name: 'name', type: 'text', autocomplete: 'name' },
  { name: 'email', type: 'email', autocomplete: 'email', hint: 'We send the receipt here.' },
  { name: 'address', type: 'text', autocomplete: 'street-address' },
  { name: 'city', type: 'text', autocomplete: 'address-level2' },
  { name: 'postal_code', type: 'text', autocomplete: 'postal-code' },
];
const PAYMENT: FieldSpec[] = [
  { name: 'card_number', type: 'text', autocomplete: 'cc-number', inputmode: 'numeric', hint: '12 to 19 digits, spaces are fine.' },
];
const CVC: FieldSpec = { name: 'cvc', type: 'text', autocomplete: 'cc-csc', inputmode: 'numeric', hint: '3 or 4 digits on the back of the card.' };

function input(f: FieldSpec, values: CheckoutValues, errors: CheckoutErrors): string {
  const id = `checkout-${f.name}`;
  const err = errors[f.name];
  const describedBy = [f.hint ? `${id}-hint` : '', err ? `${id}-error` : ''].filter(Boolean).join(' ');
  return `<div class="field">
    <label class="field-label" for="${id}">${FIELD_LABELS[f.name]}</label>
    ${f.hint ? `<p class="field-hint" id="${id}-hint">${esc(f.hint)}</p>` : ''}
    ${err ? `<p class="field-error" id="${id}-error"><span class="sr-only">Error:</span> ${esc(err)}</p>` : ''}
    <input class="input" id="${id}" name="${f.name}" type="${f.type}" autocomplete="${f.autocomplete}"${f.inputmode ? ` inputmode="${f.inputmode}"` : ''} value="${esc(values[f.name] ?? '')}"${describedBy ? ` aria-describedby="${describedBy}"` : ''}${err ? ' aria-invalid="true"' : ''} required>
  </div>`;
}

export function ErrorSummary({ errors }: { errors: CheckoutErrors }): string {
  const entries = Object.entries(errors) as [CheckoutField, string][];
  if (entries.length === 0) return '';
  return `<div class="error-summary" id="error-summary" role="alert" tabindex="-1" autofocus aria-labelledby="error-summary-title">
  <h2 class="error-summary__title" id="error-summary-title">There ${entries.length === 1 ? 'is a problem' : `are ${entries.length} problems`} with your details</h2>
  <ul>${entries.map(([k, msg]) => `<li><a href="#checkout-${k}">${esc(msg)}</a></li>`).join('')}</ul>
</div>`;
}

export function CheckoutForm({ values, errors }: { values: CheckoutValues; errors: CheckoutErrors }): string {
  return `${StepIndicator({ current: 'Details' })}
${ErrorSummary({ errors })}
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
  <button type="submit" class="btn btn-primary">Place order</button>
</form>`;
}
