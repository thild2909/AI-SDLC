/**
 * Issue-tracker glyphs (own drawings, 14×14 grid, currentColor):
 *  - StatusIcon: where a work item / task is on the delivery path. The ring fills clockwise with progress
 *    (dotted = not picked up, empty = queued, wedge = how far along, filled check = done), a centre dot = waiting on a
 *    person, a cross / slash = closed without shipping.
 *  - RiskIcon: risk tier as signal bars (T1–T3), a filled square with "!" for T4, a dash for T0.
 *  - ProgressRing: done / total.
 * Server- and client-safe (no hooks).
 */
import { STAGE_LABEL, type WorkStatus } from '@/lib/work';

type Shape =
  | { kind: 'dotted' } | { kind: 'ring' } | { kind: 'wedge'; f: number } | { kind: 'wait' } | { kind: 'done' }
  | { kind: 'cross' } | { kind: 'slash' };
interface Look { shape: Shape; color: string; label: string }

const MUTED = 'text-zinc-400 dark:text-zinc-500';
const SHAPE = 'text-zinc-500 dark:text-zinc-400';
const BUILD = 'text-amber-500 dark:text-amber-400';
const VERIFY = 'text-emerald-600 dark:text-emerald-400';
const DONE = 'text-brand-600 dark:text-brand-400';
const PERSON = 'text-orange-500 dark:text-orange-400';
const BAD = 'text-red-600 dark:text-red-400';

/** Work item lifecycle → glyph. */
const WORK: Record<WorkStatus, Omit<Look, 'label'>> = {
  intake: { shape: { kind: 'dotted' }, color: MUTED },
  discovery: { shape: { kind: 'wedge', f: 0.125 }, color: SHAPE },
  clarifying: { shape: { kind: 'wait' }, color: PERSON },
  specified: { shape: { kind: 'wedge', f: 0.25 }, color: SHAPE },
  planned: { shape: { kind: 'ring' }, color: SHAPE },
  in_progress: { shape: { kind: 'wedge', f: 0.5 }, color: BUILD },
  verifying: { shape: { kind: 'wedge', f: 0.75 }, color: VERIFY },
  awaiting_approval: { shape: { kind: 'wait' }, color: PERSON },
  releasing: { shape: { kind: 'wedge', f: 0.875 }, color: VERIFY },
  done: { shape: { kind: 'done' }, color: DONE },
  rolled_back: { shape: { kind: 'slash' }, color: BAD },
  rejected: { shape: { kind: 'cross' }, color: BAD },
  cancelled: { shape: { kind: 'cross' }, color: MUTED },
};

/** Agent task lifecycle → glyph (platform TaskStatus). */
const TASK: Record<string, Omit<Look, 'label'>> = {
  pending: { shape: { kind: 'dotted' }, color: MUTED },
  planned: { shape: { kind: 'dotted' }, color: MUTED },
  blocked: { shape: { kind: 'slash' }, color: BAD },
  ready: { shape: { kind: 'ring' }, color: SHAPE },
  leased: { shape: { kind: 'wedge', f: 0.125 }, color: BUILD },
  running: { shape: { kind: 'wedge', f: 0.5 }, color: BUILD },
  checkpointed: { shape: { kind: 'wedge', f: 0.5 }, color: BUILD },
  recovering: { shape: { kind: 'wedge', f: 0.5 }, color: BUILD },
  paused: { shape: { kind: 'wait' }, color: PERSON },
  needs_fix: { shape: { kind: 'wedge', f: 0.5 }, color: BAD },
  verifying: { shape: { kind: 'wedge', f: 0.75 }, color: VERIFY },
  completed: { shape: { kind: 'done' }, color: DONE },
  failed: { shape: { kind: 'cross' }, color: BAD },
  escalated: { shape: { kind: 'wait' }, color: PERSON },
  cancelled: { shape: { kind: 'cross' }, color: MUTED },
};

export function statusLook(status: string, scope: 'work' | 'task' = 'work'): Look {
  const label = (STAGE_LABEL as Record<string, string>)[status] ?? status.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  const look = scope === 'work' ? (WORK as Record<string, Omit<Look, 'label'>>)[status] ?? TASK[status] : TASK[status] ?? (WORK as Record<string, Omit<Look, 'label'>>)[status];
  return { ...(look ?? { shape: { kind: 'ring' }, color: SHAPE }), label };
}

/** Clockwise pie wedge of radius r from 12 o'clock, fraction f (0–1) of the circle. */
function wedge(f: number, r = 3.5): string {
  if (f >= 1) return `M7 ${7 - r}A${r} ${r} 0 1 1 6.99 ${7 - r}Z`;
  const a = f * 2 * Math.PI;
  const x = 7 + r * Math.sin(a);
  const y = 7 - r * Math.cos(a);
  return `M7 7L7 ${7 - r}A${r} ${r} 0 ${f > 0.5 ? 1 : 0} 1 ${x.toFixed(3)} ${y.toFixed(3)}Z`;
}

export function StatusIcon({ status, scope = 'work', className = 'size-4', title }: { status: string; scope?: 'work' | 'task'; className?: string; title?: string }) {
  const { shape, color, label } = statusLook(status, scope);
  return (
    <svg viewBox="0 0 14 14" fill="none" className={`shrink-0 ${color} ${className}`} role="img" aria-label={title ?? label}>
      <title>{title ?? label}</title>
      {shape.kind === 'dotted' ? (
        Array.from({ length: 14 }, (_, i) => {
          const a = (i / 14) * 2 * Math.PI;
          return <circle key={i} cx={7 + 6 * Math.sin(a)} cy={7 - 6 * Math.cos(a)} r={0.6} fill="currentColor" />;
        })
      ) : shape.kind === 'done' ? (
        <>
          <circle cx="7" cy="7" r="6.25" fill="currentColor" />
          <path d="M4.4 7.2 6.2 9l3.4-3.8" stroke="white" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="dark:stroke-zinc-900" />
        </>
      ) : (
        <>
          <circle cx="7" cy="7" r="6" stroke="currentColor" strokeWidth="1.5" />
          {shape.kind === 'wedge' ? <path d={wedge(shape.f)} fill="currentColor" /> : null}
          {shape.kind === 'wait' ? <circle cx="7" cy="7" r="2" fill="currentColor" /> : null}
          {shape.kind === 'cross' ? <path d="m5 5 4 4m0-4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /> : null}
          {shape.kind === 'slash' ? <path d="m4.6 4.6 4.8 4.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /> : null}
        </>
      )}
    </svg>
  );
}

const RISK: Record<string, { bars: number; color: string; label: string }> = {
  T0: { bars: 0, color: 'text-zinc-400 dark:text-zinc-500', label: 'T0 · routine' },
  T1: { bars: 1, color: 'text-brand-600 dark:text-brand-400', label: 'T1 · low risk' },
  T2: { bars: 2, color: 'text-amber-500 dark:text-amber-400', label: 'T2 · medium risk' },
  T3: { bars: 3, color: 'text-orange-500 dark:text-orange-400', label: 'T3 · high risk' },
  T4: { bars: 4, color: 'text-red-600 dark:text-red-400', label: 'T4 · critical risk' },
};
export const riskLabel = (tier: string | null | undefined) => (tier ? RISK[tier]?.label ?? tier : 'No risk tier');

/** Risk tier as signal bars (14px). */
export function RiskIcon({ tier, className = 'size-3.5' }: { tier: string | null | undefined; className?: string }) {
  const r = (tier && RISK[tier]) || null;
  const label = riskLabel(tier);
  if (!r || r.bars === 0) {
    return <svg viewBox="0 0 16 16" className={`shrink-0 text-zinc-400 dark:text-zinc-500 ${className}`} role="img" aria-label={label}><title>{label}</title><path d="M3 8h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>;
  }
  if (r.bars === 4) {
    return (
      <svg viewBox="0 0 16 16" className={`shrink-0 ${r.color} ${className}`} role="img" aria-label={label}>
        <title>{label}</title>
        <rect x="2" y="2" width="12" height="12" rx="3" fill="currentColor" />
        <path d="M8 5v3.6" stroke="white" strokeWidth="1.7" strokeLinecap="round" className="dark:stroke-zinc-900" />
        <circle cx="8" cy="11" r="0.95" fill="white" className="dark:fill-zinc-900" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" className={`shrink-0 ${r.color} ${className}`} role="img" aria-label={label}>
      <title>{label}</title>
      {[0, 1, 2].map((i) => {
        const h = 6 + i * 3;
        return <rect key={i} x={2 + i * 4.25} y={14 - h} width="3.5" height={h} rx="1" fill="currentColor" opacity={i < r.bars ? 1 : 0.3} />;
      })}
    </svg>
  );
}

/** done / total as a ring (12 o'clock start); blue once complete. */
export function ProgressRing({ done, total, className = 'size-3.5' }: { done: number; total: number; className?: string }) {
  const f = total > 0 ? Math.min(1, done / total) : 0;
  const c = 2 * Math.PI * 5;
  return (
    <svg viewBox="0 0 14 14" className={`shrink-0 -rotate-90 ${f >= 1 ? 'text-brand-600 dark:text-brand-400' : 'text-zinc-700 dark:text-zinc-200'} ${className}`} aria-hidden>
      <circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="1.5" />
      {f > 0 ? <circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeDasharray={`${c * f} ${c}`} /> : null}
    </svg>
  );
}

/** Short, stable display key for a work item / task id: "WI-7KQ2". */
export function shortKey(id: string, prefix = 'WI'): string {
  const tail = id.replace(/^[a-z]+_/, '').slice(-4).toUpperCase();
  return `${prefix}-${tail}`;
}
