/**
 * Engineering SDLC building blocks (server components): the 8-step rail, a state glyph, the workflow list and the
 * project filter. Data comes from the pages (app/engineering/*); the step catalog from lib/engineering.ts.
 */
import { Check, CircleDashed, CircleDot, Cog, FolderClosed, GitBranch, Hand, RotateCcw, X } from 'lucide-react';
import Link from 'next/link';
import { AgentAvatar } from '@/components/issues/agent';
import { ENGINEERING_STEPS, STATE_TEXT, type StepState, type WorkflowStep } from '@/lib/engineering';
import { formatDateTime, formatRelative } from '@/lib/format';

/** Agent that does the bulk of each step's work (who the step is "handed to"); the person gate is `step.approver`. */
export const STEP_AGENT: Readonly<Record<number, { role: string; label: string }>> = {
  1: { role: 'ba', label: 'Business Analyst' }, 2: { role: 'planner', label: 'Planner' }, 3: { role: 'architect', label: 'Architect' },
  4: { role: 'designer', label: 'UI/UX Designer' }, 5: { role: 'developer', label: 'Developer' }, 6: { role: 'qa', label: 'QA' },
  7: { role: 'release', label: 'Release' }, 8: { role: 'monitoring', label: 'Monitoring' },
};

const withProject = (href: string, projectId?: string) => `${href}${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`;

/** Step number in a ring: brand when it has work now, amber when a person is the next actor, faint when empty. */
function StepDot({ n, c, on }: { n: number; c: { now: number; waiting: number }; on: boolean }) {
  const tone = c.waiting ? 'border-orange-500 text-orange-700 dark:border-orange-400 dark:text-orange-300'
    : c.now ? 'border-brand-500 text-brand-700 dark:border-brand-400 dark:text-brand-300'
      : 'border-zinc-300 text-zinc-500 dark:border-zinc-600 dark:text-zinc-400';
  return <span className={`grid size-5 shrink-0 place-items-center rounded-full border-[1.5px] text-[10px] font-semibold tabular-nums ${tone} ${on ? 'bg-canvas dark:bg-canvas-dark' : ''}`} aria-hidden>{n}</span>;
}

function StepCount({ c }: { c: { now: number; waiting: number } }) {
  if (!c.now) return <span className="text-caption text-zinc-400 dark:text-zinc-500">Empty</span>;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-caption tabular-nums">
      <span className="font-medium text-ink dark:text-zinc-100">{c.now}</span><span className="text-zinc-500 dark:text-zinc-400">now</span>
      {c.waiting ? <span className="inline-flex items-center gap-1 whitespace-nowrap font-medium text-orange-700 dark:text-orange-300" title={`${c.waiting} waiting on a person`}><span className="size-1.5 rounded-full bg-orange-500" aria-hidden />{c.waiting} waiting</span> : null}
    </span>
  );
}

/** Horizontal 8-step rail (SDLC overview, and small screens of a step page): each step, its agent, and its load now. */
export function StepRail({ counts, active, projectId, className = '' }: { counts: Map<number, { now: number; waiting: number }>; active?: number; projectId?: string | undefined; className?: string }) {
  return (
    <nav aria-label="SDLC steps" className={`-mx-4 mb-6 overflow-x-auto px-4 pb-1 sm:-mx-6 sm:px-6 ${className}`}>
      <ol className="flex min-w-[960px] items-stretch">
        {ENGINEERING_STEPS.map((s, i) => {
          const c = counts.get(s.step) ?? { now: 0, waiting: 0 };
          const on = active === s.step;
          const agent = STEP_AGENT[s.step];
          return (
            <li key={s.slug} className="flex min-w-0 flex-1 items-center">
              <Link href={withProject(`/engineering/${s.slug}`, projectId)} aria-current={on ? 'page' : undefined} title={s.title}
                className={`group flex min-w-0 flex-1 flex-col gap-1 rounded-lg border px-2.5 py-2 text-ink no-underline shadow-card transition-colors hover:no-underline dark:text-zinc-100 ${on
                  ? 'border-brand-400 bg-canvas ring-2 ring-brand-500/20 dark:border-brand-500 dark:bg-canvas-dark'
                  : 'border-line bg-canvas hover:border-zinc-300 dark:border-line-dark dark:bg-canvas-dark dark:hover:border-zinc-600'}`}>
                <span className="flex min-w-0 items-center gap-1.5">
                  <StepDot n={s.step} c={c} on={on} />
                  <span className="truncate text-label font-medium">{s.short}</span>
                </span>
                {agent ? <span className="flex min-w-0 items-center gap-1 pl-0.5 text-caption text-zinc-500 dark:text-zinc-400"><span aria-hidden className="text-faint dark:text-faint-dark">↳</span><AgentAvatar role={agent.role} size="xs" /><span className="truncate">{agent.label}</span></span> : null}
                <span className="pl-0.5"><StepCount c={c} /></span>
              </Link>
              {i < ENGINEERING_STEPS.length - 1 ? <span aria-hidden className="h-px w-2 shrink-0 bg-line dark:bg-line-dark" /> : null}
            </li>
          );
        })}
      </ol>
      <p className="mt-2 flex items-center gap-1.5 text-caption text-zinc-500 dark:text-zinc-400"><RotateCcw className="size-3" aria-hidden />Step 8 feeds incidents and improvements back into steps 1–2 as new work items.</p>
    </nav>
  );
}

/** Vertical step list of a step page (workflow-editor style): one card per step, the current one ringed. */
export function StepNav({ counts, active, projectId }: { counts: Map<number, { now: number; waiting: number }>; active: number; projectId?: string | undefined }) {
  return (
    <nav aria-label="SDLC steps" className="lg:sticky lg:top-0 lg:self-start">
      <Link href={withProject('/engineering', projectId)} className="mb-2 flex h-7 items-center gap-1.5 rounded-md px-1.5 text-label text-zinc-500 no-underline transition-colors hover:bg-hover hover:text-ink hover:no-underline dark:text-zinc-400 dark:hover:bg-hover-dark dark:hover:text-zinc-50">
        <GitBranch className="size-3.5" aria-hidden />Overview
      </Link>
      <ol className="space-y-1.5">
        {ENGINEERING_STEPS.map((s) => {
          const c = counts.get(s.step) ?? { now: 0, waiting: 0 };
          const on = active === s.step;
          const agent = STEP_AGENT[s.step];
          return (
            <li key={s.slug}>
              <Link href={withProject(`/engineering/${s.slug}`, projectId)} aria-current={on ? 'page' : undefined} title={s.title}
                className={`block rounded-lg border px-2.5 py-2 text-ink no-underline transition-colors hover:no-underline dark:text-zinc-100 ${on
                  ? 'border-brand-400 bg-canvas shadow-card ring-2 ring-brand-500/20 dark:border-brand-500 dark:bg-canvas-dark'
                  : 'border-line bg-canvas hover:border-zinc-300 dark:border-line-dark dark:bg-canvas-dark dark:hover:border-zinc-600'}`}>
                <span className="flex items-center gap-2">
                  <StepDot n={s.step} c={c} on={on} />
                  <span className="min-w-0 flex-1 truncate text-label font-medium">{s.short}</span>
                  {c.now ? <span className={`text-caption font-medium tabular-nums ${c.waiting ? 'text-orange-700 dark:text-orange-300' : 'text-zinc-500 dark:text-zinc-400'}`}>{c.now}</span> : null}
                </span>
                {agent ? <span className="mt-0.5 flex items-center gap-1 pl-7 text-caption text-zinc-500 dark:text-zinc-400"><span aria-hidden className="text-faint dark:text-faint-dark">↳</span>{agent.label} Agent</span> : null}
              </Link>
            </li>
          );
        })}
      </ol>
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

/** The step's workflow as a handoff timeline: agent steps, platform steps, and the person gate highlighted. */
export function Workflow({ steps, agentRole }: { steps: WorkflowStep[]; agentRole?: string | undefined }) {
  return (
    <ol className="relative space-y-3 before:absolute before:top-2 before:bottom-2 before:left-[9px] before:w-px before:bg-line dark:before:bg-line-dark">
      {steps.map((w, i) => (
        <li key={i} className="relative flex gap-3 text-label">
          <span className="relative z-10 rounded-full bg-canvas ring-4 ring-canvas dark:bg-canvas-dark dark:ring-canvas-dark">
            {w.by === 'human' ? <AgentAvatar person size="sm" title="Person (gate)" />
              : w.by === 'system' ? <span className="grid size-5 place-items-center rounded-full bg-zinc-100 text-zinc-500 dark:bg-white/10 dark:text-zinc-400" title="Platform"><Cog className="size-3" aria-hidden /></span>
                : <AgentAvatar role={agentRole} size="sm" title="AI agent" />}
          </span>
          <span className={`pt-px ${w.by === 'human' ? 'font-medium text-orange-800 dark:text-orange-200' : 'text-zinc-700 dark:text-zinc-300'}`}>{w.text}</span>
        </li>
      ))}
    </ol>
  );
}

/**
 * Recorded / expected deliverables of one step. Green when complete; amber when the step is already passed (or in
 * progress past it) but records are missing — a gap to chase; grey otherwise. `loading` while the counts stream in.
 */
export function RecordCount({ ready, total, notApplicable = 0, state, loading, long }: { ready?: number | undefined; total?: number | undefined; notApplicable?: number | undefined; state: StepState; loading?: boolean; long?: boolean }) {
  if (loading) return <span className="inline-block h-2.5 w-7 animate-pulse rounded bg-zinc-200 align-middle dark:bg-zinc-700" aria-label="Loading record counts" />;
  if (!total) return null;
  // deliverables that do not apply to the work item (no UI, no data model, no API…) are neither expected nor missing
  const applicable = total - notApplicable;
  if (applicable <= 0) return <span className="text-[11px] text-zinc-400 dark:text-zinc-500" title="None of this step's deliverables apply to this work item">N/A</span>;
  const tone = ready === applicable ? 'text-emerald-700 dark:text-emerald-400' : state === 'done' ? 'text-amber-700 dark:text-amber-400' : 'text-zinc-500 dark:text-zinc-400';
  return (
    <span className={`text-[11px] tabular-nums ${tone}`} title={state === 'done' && ready !== applicable ? 'Step passed with missing records' : notApplicable ? `${notApplicable} not applicable` : undefined}>
      {ready}/{applicable}{long ? ' deliverables recorded' : ''}{long && state === 'done' && ready !== applicable ? ' · missing records' : ''}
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
    <form action={action} className="flex items-center gap-1.5" aria-label="Filter by project">
      <label className="relative flex items-center">
        <span className="sr-only">Project</span>
        <FolderClosed className="pointer-events-none absolute left-2.5 size-3.5 text-zinc-500" aria-hidden />
        <select name="projectId" defaultValue={projectId ?? ''} className="!h-8 max-w-56 !pl-8">
          <option value="">All projects</option>
          {projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
        </select>
      </label>
      <button className="btn-secondary">Apply</button>
    </form>
  );
}
