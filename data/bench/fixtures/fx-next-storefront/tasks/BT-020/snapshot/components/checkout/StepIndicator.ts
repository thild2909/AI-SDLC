import { esc } from '../../lib/html.ts';

export const STEPS = ['Cart', 'Details', 'Confirmation'] as const;

export function StepIndicator({ current }: { current: (typeof STEPS)[number] }): string {
  return `<div class="step-indicator">${STEPS.map((s) => `<span class="step${s === current ? ' step--current' : ''}">${esc(s)}</span>`).join('')}</div>`;
}
