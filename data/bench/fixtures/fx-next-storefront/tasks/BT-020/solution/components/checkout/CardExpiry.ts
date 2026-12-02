import { esc } from '../../lib/html.ts';
import type { CheckoutErrors, CheckoutValues } from '../../lib/checkout/validate.ts';

const YEAR0 = 2026;

function select(name: 'exp_month' | 'exp_year', label: string, autocomplete: string, options: string[], values: CheckoutValues, errors: CheckoutErrors): string {
  const id = `checkout-${name}`;
  const err = errors[name];
  return `<div class="field field--inline">
    <label class="field-label" for="${id}">${label}</label>
    ${err ? `<p class="field-error" id="${id}-error"><span class="sr-only">Error:</span> ${esc(err)}</p>` : ''}
    <select class="input" id="${id}" name="${name}" autocomplete="${autocomplete}"${err ? ` aria-invalid="true" aria-describedby="${id}-error"` : ''} required>
      <option value="">--</option>
      ${options.map((o) => `<option value="${o}"${values[name] === o ? ' selected' : ''}>${o}</option>`).join('')}
    </select>
  </div>`;
}

export function CardExpiry({ values, errors }: { values: CheckoutValues; errors: CheckoutErrors }): string {
  const months = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'));
  const years = Array.from({ length: 11 }, (_, i) => String(YEAR0 + i));
  return `<fieldset class="card-expiry">
  <legend class="field-label">Expiry date</legend>
  ${select('exp_month', 'Month', 'cc-exp-month', months, values, errors)}
  ${select('exp_year', 'Year', 'cc-exp-year', years, values, errors)}
</fieldset>`;
}
