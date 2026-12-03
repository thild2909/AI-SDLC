/**
 * Work item lists of an SDLC step page (server components): at the step now, rolled back, and "Completed this step"
 * as a button to /engineering/<step>/completed (its own page: filters, record counts, pages).
 */
import { ArrowRight, CheckCheck, FileText } from 'lucide-react';
import Link from 'next/link';
import { Ago, RecordCount, StateGlyph } from '@/components/engineering/sdlc';
import { HolderBadge } from '@/components/issues/agent';
import { RiskIcon, shortKey } from '@/components/issues/icons';
import { STATE_TEXT, recordsHref, resolveStepState, type EngineeringStep, type StepFacts } from '@/lib/engineering';
import { READINESS_LIMIT, loadReadiness, type Readiness } from '@/lib/server/engineering';
import type { WorkItemRow } from '@/lib/trpc/types';
import { STAGE_LABEL, type WorkStatus } from '@/lib/work';

export interface ListsProps {
  step: EngineeringStep; now: WorkItemRow[]; through: WorkItemRow[]; stopped: WorkItemRow[]; projectName: Map<string, string>; showProject: boolean;
  facts: (wi: string) => StepFacts; active: Readiness;
  /** "Completed this step" is a button to this page (/engineering/<step>/completed): that list grows long. */
  completedHref: string;
}

export async function ListsWithCounts(p: ListsProps) {
  const more = await loadReadiness([...p.now, ...p.stopped, ...p.through].filter((w) => !p.active.has(w.workItemId)).slice(0, READINESS_LIMIT).map((w) => w.workItemId));
  return <Lists {...p} readiness={new Map([...p.active, ...more])} />;
}

/** `readiness` null = counts still loading (only the first READINESS_LIMIT items get counts). */
export function Lists({ step, now, through, stopped, projectName, showProject, facts, active, readiness, completedHref }: ListsProps & { readiness: Readiness | null }) {
  const counted = new Set([...now, ...stopped, ...through].filter((w) => !active.has(w.workItemId)).slice(0, READINESS_LIMIT).map((w) => w.workItemId));
  const common = { step, projectName, showProject, readiness: readiness ?? active, loadingCounts: readiness === null, counted, facts };
  return (
    <>
      <WorkList id="now" title={step.step === 8 ? 'Released, under monitoring' : 'At this step now'} items={now} {...common}
        empty={step.step === 8 ? 'Nothing released yet.' : 'No work item is at this step right now.'} />
      {stopped.length ? <WorkList id="stopped" title="Rolled back" items={stopped} {...common} /> : null}
      {step.step < 8 ? <CompletedButton href={completedHref} count={through.length} /> : null}
    </>
  );
}

function WorkList({ id, step, title, items, projectName, showProject, empty, note, readiness, loadingCounts, counted, facts }: {
  id: string; step: EngineeringStep; title: string; items: WorkItemRow[]; projectName: Map<string, string>; showProject: boolean; empty?: string; note?: string | null;
  readiness: Readiness; loadingCounts: boolean; counted: Set<string>; facts: (wi: string) => StepFacts;
}) {
  const rd = (wi: string) => readiness.get(wi)?.get(step.step);
  const now = id === 'now';
  return (
    <section aria-labelledby={`h-${id}`}>
      <div className="mb-2.5 flex flex-wrap items-baseline gap-x-2">
        <h2 id={`h-${id}`} className="text-body font-semibold">{title}</h2>
        <span className="text-label text-zinc-500 tabular-nums dark:text-zinc-400">{items.length}</span>
        {note ? <span className="text-caption text-zinc-500 dark:text-zinc-400">· {note}</span> : null}
      </div>
      {items.length === 0 ? <p className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-label text-zinc-500 dark:border-line-dark dark:text-zinc-400">{empty}</p> : (
        <ul className={now ? 'grid gap-2.5 md:grid-cols-2 2xl:grid-cols-3' : 'divide-y divide-line overflow-hidden rounded-xl border border-line bg-canvas dark:divide-line-dark dark:border-line-dark dark:bg-canvas-dark'}>
          {items.map((w) => {
            const st = resolveStepState(w.status, step.step, facts(w.workItemId));
            const r = rd(w.workItemId);
            const meta = <>{showProject ? <>{projectName.get(w.projectId) ?? w.projectId} · </> : null}{STAGE_LABEL[w.status as WorkStatus] ?? w.status}</>;
            if (!now) {
              return (
                <li key={w.workItemId} className="flex items-center gap-2.5 px-3 py-2 text-label transition-colors hover:bg-hover/50 dark:hover:bg-hover-dark/50">
                  <StateGlyph state={st} />
                  <span className="shrink-0 text-caption tabular-nums text-zinc-500 dark:text-zinc-400">{shortKey(w.workItemId)}</span>
                  <Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="min-w-0 flex-1 truncate font-medium text-ink no-underline hover:underline dark:text-zinc-100" title={w.title}>{w.title}</Link>
                  <span className="hidden max-w-[12rem] truncate text-caption text-zinc-500 sm:block dark:text-zinc-400">{meta}</span>
                  {step.step < 8 ? <Link href={recordsHref(w.workItemId, step)} className="shrink-0 no-underline hover:underline"><RecordCount ready={r?.ready} total={r?.total} notApplicable={r?.notApplicable} state={st} loading={loadingCounts && counted.has(w.workItemId)} /></Link> : null}
                  <span className="w-16 shrink-0 text-right text-caption text-zinc-500 dark:text-zinc-400"><Ago iso={w.updatedAt} /></span>
                </li>
              );
            }
            return (
              <li key={w.workItemId} className="relative flex flex-col rounded-lg border border-line bg-canvas px-3 py-2.5 shadow-card transition-colors hover:border-zinc-300 dark:border-line-dark dark:bg-canvas-dark dark:hover:border-zinc-600">
                <div className="flex items-center gap-1.5">
                  <RiskIcon tier={w.riskTier} />
                  <span className="text-caption tabular-nums text-zinc-500 dark:text-zinc-400">{shortKey(w.workItemId)}</span>
                  <span className="ml-auto"><HolderBadge status={w.status} waiting={st === 'waiting'} /></span>
                </div>
                <Link href={`/work/${encodeURIComponent(w.workItemId)}`} title={w.title}
                  className="mt-1.5 line-clamp-2 text-body leading-snug font-medium text-ink no-underline after:absolute after:inset-0 after:rounded-lg hover:no-underline dark:text-zinc-100">{w.title}</Link>
                <p className="mt-1 truncate text-caption text-zinc-500 dark:text-zinc-400">{meta}</p>
                {step.step < 8 ? (
                  <div className="relative z-10 mt-2.5 flex flex-wrap items-center gap-1 border-t border-line pt-2 dark:border-line-dark">
                    {step.deliverables.map((d) => (
                      <Link key={d.kind} href={recordsHref(w.workItemId, step, d.kind)} className="inline-flex h-6 items-center gap-1 rounded-md border border-line px-1.5 text-caption text-zinc-700 no-underline transition-colors hover:bg-hover hover:text-ink hover:no-underline dark:border-line-dark dark:text-zinc-300 dark:hover:bg-hover-dark dark:hover:text-zinc-50">
                        <FileText className="size-3 text-zinc-400" aria-hidden />{d.title}
                      </Link>
                    ))}
                    <span className="ml-auto pl-1"><RecordCount ready={r?.ready} total={r?.total} notApplicable={r?.notApplicable} state={st} loading={loadingCounts && counted.has(w.workItemId)} /></span>
                  </div>
                ) : null}
                <span className="relative mt-2 flex items-center justify-between text-caption text-zinc-500 dark:text-zinc-400"><span>{STATE_TEXT[st]}</span><Ago iso={w.updatedAt} /></span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** "Completed this step": one row that opens the full list (/engineering/<step>/completed). */
function CompletedButton({ href, count }: { href: string; count: number }) {
  if (count === 0) return <p className="rounded-xl border border-dashed border-line px-4 py-4 text-center text-label text-zinc-500 dark:border-line-dark dark:text-zinc-400">No work item has completed this step yet.</p>;
  return (
    <Link href={href} className="group flex items-center gap-3 rounded-xl border border-line bg-canvas px-4 py-3 text-ink no-underline transition-colors hover:border-zinc-300 hover:no-underline dark:border-line-dark dark:bg-canvas-dark dark:text-zinc-100 dark:hover:border-zinc-600">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"><CheckCheck className="size-4" aria-hidden /></span>
      <span className="min-w-0 flex-1">
        <span className="block text-body font-semibold">Completed this step <span className="font-normal text-zinc-500 tabular-nums dark:text-zinc-400">{count}</span></span>
        <span className="block text-caption text-zinc-500 dark:text-zinc-400">Work items that went through this step, with their records</span>
      </span>
      <span className="flex shrink-0 items-center gap-1 text-label font-medium text-zinc-600 group-hover:text-ink dark:text-zinc-300 dark:group-hover:text-zinc-50">View all<ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" aria-hidden /></span>
    </Link>
  );
}
