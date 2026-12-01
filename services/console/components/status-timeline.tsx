/** Work-item lifecycle timeline (server-safe). */
import { formatDateTime, humanize } from '@/lib/format';
import { buildTimeline, formatDuration, type TransitionLike } from '@/lib/timeline';
import { Badge } from './ui';

const DOT: Record<string, string> = {
  done: 'bg-emerald-600 border-emerald-600 dark:bg-emerald-400 dark:border-emerald-400',
  current: 'bg-sky-600 border-sky-600 ring-4 ring-sky-200 dark:bg-sky-400 dark:border-sky-400 dark:ring-sky-900',
  upcoming: 'bg-white border-slate-300 dark:bg-slate-900 dark:border-slate-600',
  skipped: 'bg-slate-200 border-slate-300 dark:bg-slate-700 dark:border-slate-600',
};

export function StatusTimeline({ transitions, current }: { transitions: readonly TransitionLike[]; current: string }) {
  const t = buildTimeline(transitions, current);
  return (
    <div className="space-y-4">
      {t.terminal ? <p><Badge value={t.terminal} /> <span className="muted text-sm">ended off the happy path</span></p> : null}
      <ol className="flex flex-wrap gap-y-3" aria-label="Lifecycle">
        {t.steps.map((s, i) => (
          <li key={s.status} className="flex items-center" aria-current={s.state === 'current' ? 'step' : undefined}>
            <div className="flex flex-col items-center px-1 text-center" title={s.at ? `${formatDateTime(s.at)} by ${s.actor ?? '?'}${s.visits > 1 ? ` (${s.visits} visits)` : ''}` : undefined}>
              <span aria-hidden="true" className={`h-3 w-3 rounded-full border-2 ${DOT[s.state]}`} />
              <span className={`mt-1 text-xs ${s.state === 'current' ? 'font-semibold' : s.state === 'upcoming' || s.state === 'skipped' ? 'muted' : ''}`}>{humanize(s.status)}</span>
              <span className="sr-only">({s.state})</span>
            </div>
            {i < t.steps.length - 1 ? <span aria-hidden="true" className="h-0.5 w-4 bg-slate-300 dark:bg-slate-700 sm:w-6" /> : null}
          </li>
        ))}
      </ol>
      <details>
        <summary className="cursor-pointer text-sm">Transition history ({t.history.length}) · elapsed {formatDuration(t.durationMs)}</summary>
        <ol className="mt-2 space-y-1 text-sm">
          {t.history.map((h, i) => (
            <li key={i} className="flex flex-wrap gap-x-2">
              <time className="mono muted" dateTime={h.at}>{formatDateTime(h.at)}</time>
              <span>{h.from ? humanize(h.from) : '∅'} → <strong>{humanize(h.to)}</strong>{h.backwards ? <span className="text-amber-700 dark:text-amber-300"> (rework)</span> : null}</span>
              <span className="muted">{h.actor}</span>
              {h.reason ? <span className="muted">— {h.reason}</span> : null}
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}
