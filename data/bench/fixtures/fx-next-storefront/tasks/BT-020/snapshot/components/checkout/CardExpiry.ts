import type { CheckoutErrors, CheckoutValues } from '../../lib/checkout/validate.ts';
import { esc } from '../../lib/html.ts';

const YEAR0 = 2026;

export function CardExpiry({ values, errors }: { values: CheckoutValues; errors: CheckoutErrors }): string {
  const months = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'));
  const years = Array.from({ length: 11 }, (_, i) => String(YEAR0 + i));
  const opts = (name: 'exp_month' | 'exp_year', list: string[], blank: string) =>
    `<option value="">${blank}</option>${list.map((o) => `<option value="${o}"${values[name] === o ? ' selected' : ''}>${o}</option>`).join('')}`;
  const err = errors.exp_month ?? errors.exp_year;
  return `<div class="card-expiry">
  <span class="field-label">Expiry</span>
  <select class="input" name="exp_month">${opts('exp_month', months, 'MM')}</select>
  <select class="input" name="exp_year">${opts('exp_year', years, 'YYYY')}</select>
  ${err ? `<div class="field-error">${esc(err)}</div>` : ''}
</div>`;
}
