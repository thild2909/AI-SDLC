/**
 * One work item's journey through the delivery pipeline (same stages and phases as the work list rail): each reached
 * stage shows when it was reached; the current stage is coloured by who holds it (person / agents / done). The full
 * transition history (with actors, reasons and rework loops) is one click away.
 */
import { Check, UserRound } from 'lucide-react';
import { formatDateTime, formatRelative, humanize } from '@/lib/format';
import { buildTimeline, formatDuration, type TransitionLike } from '@/lib/timeline';
import { HUMAN_GATES, PHASES, STAGE_LABEL, type WorkStatus } from '@/lib/work';

const BUILD = new Set(['planned', 'in_progress', 'verifying', 'releasing']);
/** Current stage, coloured by who holds it: amber = a person, cobalt = agents, green = done, ink = intake. */
const currentTone = (s: string): { dot: string; text: string } =>
  s === 'done' ? { dot: 'bg-emerald-600 ring-emerald-600/20 dark:bg-emerald-400 dark:ring-emerald-400/25', text: 'text-emerald-800 dark:text-emerald-300' }
    : HUMAN_GATES.has(s) ? { dot: 'bg-amber-500 ring-amber-500/25 dark:bg-amber-400 dark:ring-amber-400/25', text: 'text-amber-800 dark:text-amber-300' }
      : BUILD.has(s) ? { dot: 'bg-brand-600 ring-brand-600/20 dark:bg-brand-400 dark:ring-brand-400/25', text: 'text-brand-800 dark:text-brand-300' }
        : { dot: 'bg-ink ring-zinc-900/15 dark:bg-white dark:ring-white/20', text: 'text-ink dark:text-white' };

export function LifecycleRail({ transitions, current }: { transitions: readonly TransitionLike[]; current: string }) {
  const t = buildTimeline(transitions, current);
  const step = new Map(t.steps.map((s) => [s.status, s]));
  return (
    <section aria-labelledby="h-lifecycle" className="panel mb-8 px-4 pt-4 pb-3 sm:px-5">
      <h2 id="h-lifecycle" className="sr-only">Lifecycle</h2>
      <div className="-mx-4 overflow-x-auto px-4 pb-1 sm:-mx-5 sm:px-5">
        <ol className="grid min-w-[760px] grid-cols-[4fr_3fr_3fr] gap-x-2">
          {PHASES.map((phase) => (
            <li key={phase.id} className="min-w-0">
              <p className="mb-2.5 text-xs font-medium text-zinc-500 dark:text-zinc-400">{phase.label}</p>
              <ol className="grid" style={{ gridTemplateColumns: `repeat(${phase.stages.length}, minmax(0, 1fr))` }}>
                {phase.stages.map((s) => {
                  const st = step.get(s);
                  const state = st?.state ?? 'upcoming';
                  const on = state === 'current';
                  const reached = state === 'done' || on;
                  const tone = currentTone(s);
                  return (
                    <li key={s} aria-current={on ? 'step' : undefined} className="relative min-w-0 pr-2"
                      title={st?.at ? `${formatDateTime(st.at)} by ${st.actor ?? 'unknown'}${st.visits > 1 ? ` (reached ${st.visits} times)` : ''}` : undefined}>
                      {/* connector to the next stage */}
                      <span aria-hidden className={`absolute top-[7px] right-0 left-4 h-0.5 rounded-full ${state === 'done' ? 'bg-zinc-400 dark:bg-zinc-500' : 'bg-zinc-200 dark:bg-zinc-700'}`} />
                      <span aria-hidden className={`relative z-10 grid size-4 place-items-center rounded-full ${
                        on ? `ring-4 ${tone.dot}`
                          : state === 'done' ? 'bg-zinc-500 text-white dark:bg-zinc-400 dark:text-ink'
                            : state === 'skipped' ? 'border-2 border-dashed border-zinc-300 bg-canvas dark:border-zinc-600 dark:bg-canvas-dark'
                              : 'border-2 border-zinc-300 bg-canvas dark:border-zinc-600 dark:bg-canvas-dark'}`}>
                        {state === 'done' ? <Check className="size-2.5" strokeWidth={3.5} /> : on ? <span className="size-1.5 rounded-full bg-white dark:bg-ink" /> : null}
                      </span>
                      <p className={`mt-2 flex items-center gap-1 truncate text-[13px] ${on ? `font-semibold ${tone.text}` : reached ? 'text-ink dark:text-zinc-100' : 'text-zinc-400 dark:text-zinc-500'}`}>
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
        <p className="mt-3 border-t border-line pt-3 text-sm dark:border-line-dark"><span className={t.terminal === 'cancelled' ? 'font-medium' : 'font-medium text-red-700 dark:text-red-400'}>{STAGE_LABEL[t.terminal as WorkStatus] ?? humanize(t.terminal)}</span>
          {t.history.at(-1)?.reason ? <span className="muted">: {t.history.at(-1)!.reason}</span> : null}</p>
      ) : null}
      {t.history.length ? (
        <details className="mt-2 border-t border-line pt-2.5 text-sm dark:border-line-dark">
          <summary className="muted cursor-pointer select-none text-[13px] hover:text-ink dark:hover:text-white">
            History: {t.history.length} change{t.history.length === 1 ? '' : 's'}{t.durationMs !== null ? ` over ${formatDuration(t.durationMs)}` : ''}
          </summary>
          <ol className="mt-3 mb-1 space-y-2 border-l-2 border-line pl-4 dark:border-line-dark">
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
