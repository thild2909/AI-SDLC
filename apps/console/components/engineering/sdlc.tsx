/**
 * Engineering SDLC building blocks (server components): the 8-step rail, a state glyph, the workflow list and the
 * project filter. Data comes from the pages (app/engineering/*); the step catalog from lib/engineering.ts.
 */
import { Bot, Check, CircleDashed, CircleDot, Cog, Hand, User, X } from 'lucide-react';
import Link from 'next/link';
import { ENGINEERING_STEPS, STATE_TEXT, type Actor, type StepState, type WorkflowStep } from '@/lib/engineering';
import { formatDateTime, formatRelative } from '@/lib/format';

/** Horizontal 8-step rail: each step with the number of work items in it now (and how many wait on a person). */
export function StepRail({ counts, active, projectId }: { counts: Map<number, { now: number; waiting: number }>; active?: number; projectId?: string | undefined }) {
  const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  return (
    <nav aria-label="SDLC steps" className="-mx-4 mb-8 overflow-x-auto px-4">
      <ol className="flex min-w-[880px] items-stretch gap-1.5">
        {ENGINEERING_STEPS.map((s, i) => {
          const c = counts.get(s.step) ?? { now: 0, waiting: 0 };
          const on = active === s.step;
          return (
            <li key={s.slug} className="flex min-w-0 flex-1 items-center gap-1.5">
              <Link href={`/engineering/${s.slug}${q}`} aria-current={on ? 'page' : undefined}
                className={`flex min-w-0 flex-1 flex-col rounded-xl border px-3 py-2.5 no-underline transition-colors ${on ? 'border-ink bg-canvas dark:border-zinc-200 dark:bg-canvas-dark' : 'border-line hover:bg-hover dark:border-line-dark dark:hover:bg-hover-dark'}`}>
                <span className="text-[11px] font-medium text-zinc-500 tabular-nums dark:text-zinc-400">Step {s.step}</span>
                <span className="truncate text-[13px] font-medium text-ink dark:text-zinc-100" title={s.title}>{s.short}</span>
                <span className="mt-1 text-xs text-zinc-500 tabular-nums dark:text-zinc-400">
                  {c.now} now{c.waiting ? <span className="text-amber-700 dark:text-amber-400"> · {c.waiting} waiting</span> : null}
                </span>
              </Link>
              {i < ENGINEERING_STEPS.length - 1 ? <span aria-hidden className="text-zinc-300 dark:text-zinc-600">›</span> : null}
            </li>
          );
        })}
      </ol>
      <p className="muted mt-2 text-xs">Step 8 feeds incidents and improvements back into steps 1–2 as new work items.</p>
    </nav>
  );
}

const GLYPH: Record<StepState, { Icon: typeof Check; cls: string }> = {
  done: { Icon: Check, cls: 'text-emerald-600 dark:text-emerald-400' },
  current: { Icon: CircleDot, cls: 'text-brand-600 dark:text-brand-400' },
  waiting: { Icon: Hand, cls: 'text-amber-600 dark:text-amber-400' },
  pending: { Icon: CircleDashed, cls: 'text-zinc-300 dark:text-zinc-600' },
  stopped: { Icon: X, cls: 'text-red-600 dark:text-red-400' },
};
export function StateGlyph({ state }: { state: StepState }) {
  const { Icon, cls } = GLYPH[state];
  return <Icon className={`size-4 ${cls}`} strokeWidth={2} aria-label={STATE_TEXT[state]} role="img" />;
}

const ACTOR: Record<Actor, { Icon: typeof Bot; label: string; cls: string }> = {
  ai: { Icon: Bot, label: 'AI agent', cls: 'text-brand-600 dark:text-brand-400' },
  human: { Icon: User, label: 'Person (gate)', cls: 'text-amber-600 dark:text-amber-400' },
  system: { Icon: Cog, label: 'Platform', cls: 'text-zinc-500 dark:text-zinc-400' },
};
export function Workflow({ steps }: { steps: WorkflowStep[] }) {
  return (
    <ol className="space-y-2 text-sm">
      {steps.map((w, i) => {
        const a = ACTOR[w.by];
        return (
          <li key={i} className="flex gap-3">
            <span className="w-5 shrink-0 text-right text-zinc-400 tabular-nums">{i + 1}.</span>
            <a.Icon className={`mt-0.5 size-4 shrink-0 ${a.cls}`} strokeWidth={1.75} aria-label={a.label} role="img" />
            <span className={w.by === 'human' ? 'font-medium' : ''}>{w.text}</span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Recorded / expected deliverables of one step. Green when complete; amber when the step is already passed (or in
 * progress past it) but records are missing — a gap to chase; grey otherwise. `loading` while the counts stream in.
 */
export function RecordCount({ ready, total, state, loading, long }: { ready?: number; total?: number; state: StepState; loading?: boolean; long?: boolean }) {
  if (loading) return <span className="inline-block h-2.5 w-7 animate-pulse rounded bg-zinc-200 align-middle dark:bg-zinc-700" aria-label="Loading record counts" />;
  if (!total) return null;
  const tone = ready === total ? 'text-emerald-700 dark:text-emerald-400' : state === 'done' ? 'text-amber-700 dark:text-amber-400' : 'text-zinc-500 dark:text-zinc-400';
  return (
    <span className={`text-[11px] tabular-nums ${tone}`} title={state === 'done' && ready !== total ? 'Step passed with missing records' : undefined}>
      {ready}/{total}{long ? ' deliverables recorded' : ''}{long && state === 'done' && ready !== total ? ' · missing records' : ''}
    </span>
  );
}

/** Relative time with the exact timestamp on hover (same as the Projects list). */
export function Ago({ iso }: { iso: string }) {
  return <time dateTime={iso} title={formatDateTime(iso)} className="whitespace-nowrap">{formatRelative(iso)}</time>;
}

export function Legend() {
  return (
    <p className="muted flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
      {(['done', 'current', 'waiting', 'pending', 'stopped'] as const).map((s) => <span key={s} className="inline-flex items-center gap-1"><StateGlyph state={s} />{STATE_TEXT[s]}</span>)}
      <span className="tabular-nums"><span className="text-emerald-700 dark:text-emerald-400">4/4</span> all recorded · <span className="text-amber-700 dark:text-amber-400">2/4</span> step passed, records missing</span>
    </p>
  );
}

export function ProjectFilter({ projects, projectId, action }: { projects: Array<{ projectId: string; name: string }>; projectId?: string | undefined; action: string }) {
  return (
    <form action={action} className="flex items-end gap-2" aria-label="Filter by project">
      <label className="flex flex-col gap-1 text-sm">Project
        <select name="projectId" defaultValue={projectId ?? ''}>
          <option value="">All projects</option>
          {projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
        </select>
      </label>
      <button className="btn-secondary">Apply</button>
    </form>
  );
}
