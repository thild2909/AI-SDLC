/**
 * Status → tone → Tailwind classes. Pure (no React), shared by server and client components.
 * Invariant (docs/00 §4): not_run / skipped / missing / unexamined are NEVER rendered with the success tone.
 */
export type Tone = 'ok' | 'bad' | 'warn' | 'info' | 'muted';

const OK = new Set(['passed', 'verified', 'approved', 'completed', 'done', 'met', 'allow', 'answered', 'decided', 'resolved', 'active', 'valid', 'sealed']);
const BAD = new Set(['failed', 'rejected', 'rolled_back', 'escalated', 'contradicted', 'deny', 'expired', 'broken', 'invalid', 'stale', 'needs_fix', 'blocked']);
const INFO = new Set(['running', 'leased', 'verifying', 'in_progress', 'ready', 'releasing', 'checkpointed', 'recovering', 'investigating', 'transform', 'open', 'discovery', 'specified']);
const MUTED = new Set(['not_required', 'beyond', 'cancelled', 'planned', 'pending', 'superseded', 'intake', 'draft']);
const WARN_FORCED = new Set(['not_run', 'skipped', 'missing', 'unexamined', 'insufficient_proof', 'waived', 'ask', 'unverified', 'awaiting_approval', 'clarifying', 'paused', 'in_review', 'gap']);

export function statusTone(status: string | null | undefined): Tone {
  const s = (status ?? '').toLowerCase();
  if (WARN_FORCED.has(s)) return 'warn';
  if (OK.has(s)) return 'ok';
  if (BAD.has(s)) return 'bad';
  if (INFO.has(s)) return 'info';
  if (MUTED.has(s)) return 'muted';
  return 'warn';
}

/** Badge classes per tone (light + dark). */
export const TONE_BADGE: Readonly<Record<Tone, string>> = {
  ok: 'bg-emerald-600/10 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300',
  bad: 'bg-red-600/10 text-red-700 dark:bg-red-400/15 dark:text-red-300',
  warn: 'bg-amber-500/15 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300',
  info: 'bg-brand-600/10 text-brand-700 dark:bg-brand-400/15 dark:text-brand-300',
  muted: 'bg-zinc-100 text-zinc-600 dark:bg-white/[0.08] dark:text-zinc-300',
};
/** SVG fill/stroke classes per tone (DAG nodes, matrix cells). */
export const TONE_SVG: Readonly<Record<Tone, { fill: string; stroke: string; text: string }>> = {
  ok: { fill: 'fill-emerald-100 dark:fill-emerald-950', stroke: 'stroke-emerald-600 dark:stroke-emerald-400', text: 'fill-emerald-900 dark:fill-emerald-100' },
  bad: { fill: 'fill-red-100 dark:fill-red-950', stroke: 'stroke-red-600 dark:stroke-red-400', text: 'fill-red-900 dark:fill-red-100' },
  warn: { fill: 'fill-amber-100 dark:fill-amber-950', stroke: 'stroke-amber-600 dark:stroke-amber-400', text: 'fill-amber-900 dark:fill-amber-100' },
  info: { fill: 'fill-brand-50 dark:fill-brand-950', stroke: 'stroke-brand-600 dark:stroke-brand-400', text: 'fill-brand-900 dark:fill-brand-100' },
  muted: { fill: 'fill-zinc-100 dark:fill-zinc-800', stroke: 'stroke-zinc-400 dark:stroke-zinc-500', text: 'fill-zinc-700 dark:fill-zinc-200' },
};
/** Text glyph per tone so status is never conveyed by colour alone (WCAG 1.4.1). */
export const TONE_GLYPH: Readonly<Record<Tone, string>> = { ok: '✓', bad: '✕', warn: '!', info: '•', muted: '–' };

export const badgeClass = (status: string | null | undefined) => TONE_BADGE[statusTone(status)];

/** Risk tier / side-effect class severity → tone (T0/SE0 low … T3+/SE3+ critical). */
export function severityTone(level: string | null | undefined): Tone {
  if (level == null || level === '') return 'muted';
  const n = Number(level.replace(/^\D+/, ''));
  if (!Number.isFinite(n)) return 'muted';
  return n <= 0 ? 'muted' : n === 1 ? 'info' : n === 2 ? 'warn' : 'bad';
}
