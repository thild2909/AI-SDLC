import { esc } from '../../lib/html.ts';

export const STEPS = ['Cart', 'Details', 'Confirmation'] as const;

export function StepIndicator({ current }: { current: (typeof STEPS)[number] }): string {
  const idx = STEPS.indexOf(current);
  const items = STEPS.map((s, i) => {
    if (i === idx) return `<li class="step step--current" aria-current="step">${esc(s)}</li>`;
    if (i < idx) return `<li class="step step--done">${s === 'Cart' ? `<a href="/cart">${esc(s)}</a>` : esc(s)}<span class="sr-only"> (completed)</span></li>`;
    return `<li class="step">${esc(s)}</li>`;
  });
  return `<nav aria-label="Checkout progress"><ol class="step-indicator">${items.join('')}</ol></nav>`;
}
