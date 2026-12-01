/**
 * Work list header: the delivery pipeline as one rail (Shape → Build → Ship) with the number of work items in each stage.
 * Each stage is the status filter. The two stages where a person must act (answer a question, approve) are marked, so
 * "is this waiting on the agents or on us?" can be read at a glance.
 */
import { UserRound } from 'lucide-react';
import Link from 'next/link';
import { CLOSED, HUMAN_GATES, PHASES, STAGE_LABEL, type PipelineCounts, type WorkStatus } from '@/lib/work';

interface Props { counts: PipelineCounts; active: WorkStatus | undefined; hrefFor: (status: WorkStatus | undefined) => string }

export function PipelineRail({ counts, active, hrefFor }: Props) {
  const n = (s: WorkStatus) => counts.byStatus[s];
  return (
    <nav aria-label="Filter by stage" className="mb-8">
      <div className="-mx-4 overflow-x-auto px-4 md:mx-0 md:px-0">
        <div className="grid min-w-[760px] grid-cols-[4fr_3fr_3fr] rounded-xl border border-line dark:border-line-dark">
          {PHASES.map((phase, pi) => (
            <section key={phase.id} aria-label={phase.label} className={pi > 0 ? 'border-l border-line dark:border-line-dark' : ''}>
              <header className="flex items-baseline gap-2 px-4 pt-3">
                <h2 className="text-sm font-semibold">{phase.label}</h2>
                <p className="muted truncate text-xs">{phase.hint}</p>
              </header>
              <ol className="grid" style={{ gridTemplateColumns: `repeat(${phase.stages.length}, minmax(0, 1fr))` }}>
                {phase.stages.map((s) => {
                  const on = active === s;
                  const gate = HUMAN_GATES.has(s);
                  const count = n(s);
                  return (
                    <li key={s} className="min-w-0">
                      <Link
                        href={hrefFor(on ? undefined : s)} aria-current={on ? 'true' : undefined}
                        title={gate ? `${STAGE_LABEL[s]}: waiting on a person` : STAGE_LABEL[s]}
                        className={`group flex flex-col gap-0.5 border-b-2 px-4 pt-2 pb-3 text-ink no-underline transition-colors hover:no-underline dark:text-zinc-100 ${on ? 'border-ink dark:border-white' : 'border-transparent hover:border-zinc-300 dark:hover:border-zinc-600'}`}
                      >
                        <span className={`text-2xl font-semibold tabular-nums tracking-tight ${count === 0 ? 'text-zinc-300 dark:text-zinc-600' : gate ? 'text-amber-700 dark:text-amber-400' : ''}`}>{count}</span>
                        <span className={`flex items-center gap-1 truncate text-[13px] ${on ? 'font-medium' : 'text-zinc-600 dark:text-zinc-400'}`}>
                          {gate ? <UserRound className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden /> : null}
                          {STAGE_LABEL[s]}
                          {gate ? <span className="sr-only"> (waiting on a person)</span> : null}
                        </span>
                      </Link>
                    </li>
                  );
                })}
              </ol>
            </section>
          ))}
        </div>
      </div>
      <p className="muted mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <span>Left the pipeline:</span>
        {CLOSED.map((s) => (
          <Link key={s} href={hrefFor(active === s ? undefined : s)} aria-current={active === s ? 'true' : undefined}
            className={`no-underline hover:underline ${active === s ? 'font-medium text-ink dark:text-white' : 'text-zinc-500 dark:text-zinc-400'}`}>
            {STAGE_LABEL[s]} <span className="tabular-nums">{n(s)}</span>
          </Link>
        ))}
        {active ? <Link href={hrefFor(undefined)} className="ml-auto">Show all stages</Link> : null}
        {counts.partial ? <span className={active ? '' : 'ml-auto'}>Counts cover the {counts.total} most recently updated items.</span> : null}
      </p>
    </nav>
  );
}
