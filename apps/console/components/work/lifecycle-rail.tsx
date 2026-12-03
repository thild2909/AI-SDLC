/**
 * One work item's journey through the delivery pipeline (same stages and phases as the work list rail): each reached
 * stage shows when it was reached; the current stage is coloured by who holds it (person / agents / done).
 * `LifecycleHistory` lists every transition (actors, reasons, rework loops).
 */
import { Check, UserRound } from 'lucide-react';
import { formatDateTime, formatRelative, humanize } from '@/lib/format';
import { buildTimeline, formatDuration, type TransitionLike } from '@/lib/timeline';
import { HUMAN_GATES, PHASES, STAGE_LABEL, type WorkStatus } from '@/lib/work';

const BUILD = new Set(['planned', 'in_progress', 'verifying', 'releasing']);
/** Current stage, coloured by who holds it: amber = a person, clay = agents, green = done, ink = intake. */
const currentTone = (s: string): { dot: string; text: string } =>
  s === 'done' ? { dot: 'bg-emerald-600 ring-emerald-600/20 dark:bg-emerald-400 dark:ring-emerald-400/25', text: 'text-emerald-800 dark:text-emerald-300' }
    : HUMAN_GATES.has(s) ? { dot: 'bg-amber-500 ring-amber-500/25 dark:bg-amber-400 dark:ring-amber-400/25', text: 'text-amber-800 dark:text-amber-300' }
      : BUILD.has(s) ? { dot: 'bg-brand-600 ring-brand-600/20 dark:bg-brand-400 dark:ring-brand-400/25', text: 'text-brand-800 dark:text-brand-300' }
        : { dot: 'bg-ink ring-zinc-900/15 dark:bg-white dark:ring-white/20', text: 'text-ink dark:text-white' };

export function LifecycleRail({ transitions, current }: { transitions: readonly TransitionLike[]; current: string }) {
  const t = buildTimeline(transitions, current);
  const step = new Map(t.steps.map((s) => [s.status, s]));
  return (
    // Container query, not viewport: the rail sits beside the properties column, so its own width decides the layout.
    // Wide: the three phases side by side. Narrow: one row per phase (label left, stages across). Never scrolls sideways.
    <section aria-label="Lifecycle" className="panel @container px-4 pt-3.5 pb-3 sm:px-5">
      <div className="pb-1">
        <ol className="grid gap-y-3.5 @3xl:grid-cols-[4fr_3fr_3fr] @3xl:gap-x-3">
          {PHASES.map((phase) => (
            <li key={phase.id} className="grid min-w-0 grid-cols-[3.75rem_minmax(0,1fr)] items-start @3xl:block">
              <p className="pt-px text-[11px] font-medium tracking-wide text-zinc-400 uppercase @3xl:mb-2 @3xl:pt-0 dark:text-zinc-500">{phase.label}</p>
              <ol className="grid" style={{ gridTemplateColumns: `repeat(${phase.stages.length}, minmax(0, 1fr))` }}>
                {phase.stages.map((s) => {
                  const st = step.get(s);
                  const state = st?.state ?? 'upcoming';
                  const on = state === 'current';
                  const reached = state === 'done' || on;
                  const tone = currentTone(s);
                  return (
                    <li key={s} aria-current={on ? 'step' : undefined} className="relative min-w-0 pr-2"
                      title={st?.at ? `${STAGE_LABEL[s]}: ${formatDateTime(st.at)} by ${st.actor ?? 'unknown'}${st.visits > 1 ? ` (reached ${st.visits} times)` : ''}` : STAGE_LABEL[s]}>
                      <span aria-hidden className={`absolute top-[7px] right-0 left-4 h-0.5 rounded-full ${state === 'done' ? 'bg-zinc-400 dark:bg-zinc-500' : 'bg-zinc-200 dark:bg-zinc-700'}`} />
                      <span aria-hidden className={`relative z-10 grid size-4 place-items-center rounded-full ${
                        on ? `ring-4 ${tone.dot}`
                          : state === 'done' ? 'bg-zinc-500 text-white dark:bg-zinc-400 dark:text-ink'
                            : state === 'skipped' ? 'border-2 border-dashed border-zinc-300 bg-canvas dark:border-zinc-600 dark:bg-canvas-dark'
                              : 'border-2 border-zinc-300 bg-canvas dark:border-zinc-600 dark:bg-canvas-dark'}`}>
                        {state === 'done' ? <Check className="size-2.5" strokeWidth={3.5} /> : on ? <span className="size-1.5 rounded-full bg-white dark:bg-ink" /> : null}
                      </span>
                      <p className={`mt-1.5 flex items-center gap-1 truncate text-[13px] leading-5 ${on ? `font-semibold ${tone.text}` : reached ? 'text-ink dark:text-zinc-100' : 'text-zinc-400 dark:text-zinc-500'}`}>
                        {HUMAN_GATES.has(s) ? <UserRound className="size-3 shrink-0" aria-hidden /> : null}
                        {STAGE_LABEL[s]}
                      </p>
                      <p className="truncate text-[11.5px] leading-4 text-zinc-500 tabular-nums dark:text-zinc-400">
                        {st?.at && reached ? formatRelative(st.at) : state === 'skipped' ? 'skipped' : ' '}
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
        <p className="mt-2.5 border-t border-line pt-2.5 text-sm dark:border-line-dark"><span className={t.terminal === 'cancelled' ? 'font-medium' : 'font-medium text-red-700 dark:text-red-400'}>{STAGE_LABEL[t.terminal as WorkStatus] ?? humanize(t.terminal)}</span>
          {t.history.at(-1)?.reason ? <span className="muted">: {t.history.at(-1)!.reason}</span> : null}</p>
      ) : null}
    </section>
  );
}

/** Every lifecycle transition, newest first. */
export function LifecycleHistory({ transitions, current }: { transitions: readonly TransitionLike[]; current: string }) {
  const t = buildTimeline(transitions, current);
  if (!t.history.length) return <p className="muted text-sm">No changes yet.</p>;
  return (
    <div className="text-sm">
      {t.durationMs !== null ? <p className="muted mb-3 text-xs">{t.history.length} change{t.history.length === 1 ? '' : 's'} over {formatDuration(t.durationMs)}</p> : null}
      <ol className="space-y-3 border-l-2 border-line pl-4 dark:border-line-dark">
        {[...t.history].reverse().map((h, i) => (
          <li key={`${h.at}-${i}`} className="relative">
            <span aria-hidden className="absolute top-2 -left-[21px] size-2 rounded-full bg-zinc-300 dark:bg-zinc-600" />
            <p>
              {h.from ? <>{STAGE_LABEL[h.from as WorkStatus] ?? humanize(h.from)} → </> : 'Created in '}
              <span className="font-medium">{STAGE_LABEL[h.to as WorkStatus] ?? humanize(h.to)}</span>
              {h.backwards ? <span className="ml-1.5 text-xs text-amber-700 dark:text-amber-400">sent back</span> : null}
            </p>
            <p className="muted text-xs"><time dateTime={h.at} className="tabular-nums">{formatDateTime(h.at)}</time> · {h.actor}</p>
            {h.reason ? <p className="mt-0.5 text-[13px] text-zinc-600 dark:text-zinc-300">{h.reason}</p> : null}
          </li>
        ))}
      </ol>
    </div>
  );
}
