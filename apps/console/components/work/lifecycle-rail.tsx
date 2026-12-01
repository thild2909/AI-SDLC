/**
 * One work item's journey through the delivery pipeline (same stages and phases as the work list rail): each reached
 * stage shows when it was reached; the current stage is coloured by who holds it (person / agents / done). The full
 * transition history (with actors, reasons and rework loops) is one click away.
 */
import { UserRound } from 'lucide-react';
import { formatDateTime, formatRelative, humanize } from '@/lib/format';
import { buildTimeline, formatDuration, type TransitionLike } from '@/lib/timeline';
import { HUMAN_GATES, PHASES, STAGE_LABEL, type WorkStatus } from '@/lib/work';

const BUILD = new Set(['planned', 'in_progress', 'verifying', 'releasing']);
const currentTone = (s: string) =>
  s === 'done' ? 'border-emerald-600 text-emerald-800 dark:border-emerald-400 dark:text-emerald-300'
    : HUMAN_GATES.has(s) ? 'border-amber-500 text-amber-800 dark:border-amber-400 dark:text-amber-300'
      : BUILD.has(s) ? 'border-brand-600 text-brand-800 dark:border-brand-400 dark:text-brand-300'
        : 'border-ink text-ink dark:border-white dark:text-white';

export function LifecycleRail({ transitions, current }: { transitions: readonly TransitionLike[]; current: string }) {
  const t = buildTimeline(transitions, current);
  const step = new Map(t.steps.map((s) => [s.status, s]));
  return (
    <section aria-labelledby="h-lifecycle" className="mb-8">
      <h2 id="h-lifecycle" className="sr-only">Lifecycle</h2>
      <div className="-mx-4 overflow-x-auto px-4 md:mx-0 md:px-0">
        <ol className="grid min-w-[760px] grid-cols-[4fr_3fr_3fr]">
          {PHASES.map((phase, pi) => (
            <li key={phase.id} className={pi > 0 ? 'pl-3' : ''}>
              <p className="mb-2 text-xs text-zinc-500 dark:text-zinc-400">{phase.label}</p>
              <ol className="grid gap-1" style={{ gridTemplateColumns: `repeat(${phase.stages.length}, minmax(0, 1fr))` }}>
                {phase.stages.map((s) => {
                  const st = step.get(s);
                  const state = st?.state ?? 'upcoming';
                  const on = state === 'current';
                  const reached = state === 'done' || on;
                  return (
                    <li key={s} aria-current={on ? 'step' : undefined} className={`min-w-0 border-t-[3px] pt-2 ${on ? currentTone(s) : reached ? 'border-zinc-400 dark:border-zinc-500' : 'border-zinc-200 dark:border-zinc-700'}`}
                      title={st?.at ? `${formatDateTime(st.at)} by ${st.actor ?? 'unknown'}${st.visits > 1 ? ` (reached ${st.visits} times)` : ''}` : undefined}>
                      <p className={`flex items-center gap-1 truncate text-[13px] ${on ? 'font-semibold' : reached ? '' : 'text-zinc-400 dark:text-zinc-500'}`}>
                        {HUMAN_GATES.has(s) ? <UserRound className="size-3 shrink-0" aria-hidden /> : null}
                        {STAGE_LABEL[s]}
                      </p>
                      <p className="truncate text-xs text-zinc-500 tabular-nums dark:text-zinc-400">
                        {st?.at && reached ? formatRelative(st.at) : state === 'skipped' ? 'skipped' : ' '}
                      </p>
                      <span className="sr-only">{on ? ' (current stage)' : reached ? ' (reached)' : state === 'skipped' ? ' (skipped)' : ' (not reached)'}</span>
                    </li>
                  );
                })}
              </ol>
            </li>
          ))}
        </ol>
      </div>
      {t.terminal ? (
        <p className="mt-3 text-sm"><span className={t.terminal === 'cancelled' ? 'font-medium' : 'font-medium text-red-700 dark:text-red-400'}>{STAGE_LABEL[t.terminal as WorkStatus] ?? humanize(t.terminal)}</span>
          {t.history.at(-1)?.reason ? <span className="muted">: {t.history.at(-1)!.reason}</span> : null}</p>
      ) : null}
      {t.history.length ? (
        <details className="mt-3 text-sm">
          <summary className="muted cursor-pointer select-none hover:text-ink dark:hover:text-white">
            History: {t.history.length} change{t.history.length === 1 ? '' : 's'}{t.durationMs !== null ? ` over ${formatDuration(t.durationMs)}` : ''}
          </summary>
          <ol className="mt-2 space-y-1.5 border-l border-line pl-4 dark:border-line-dark">
            {[...t.history].reverse().map((h, i) => (
              <li key={`${h.at}-${i}`} className="grid gap-x-3 sm:grid-cols-[10rem_minmax(0,1fr)]">
                <time dateTime={h.at} className="text-zinc-500 tabular-nums dark:text-zinc-400">{formatDateTime(h.at)}</time>
                <span>
                  {h.from ? <>{STAGE_LABEL[h.from as WorkStatus] ?? humanize(h.from)} to </> : 'Created in '}
                  <span className="font-medium">{STAGE_LABEL[h.to as WorkStatus] ?? humanize(h.to)}</span>
                  {h.backwards ? <span className="text-amber-700 dark:text-amber-400"> (sent back)</span> : null}
                  <span className="muted">, by {h.actor}</span>
                  {h.reason ? <span className="muted block">{h.reason}</span> : null}
                </span>
              </li>
            ))}
          </ol>
        </details>
      ) : null}
    </section>
  );
}
