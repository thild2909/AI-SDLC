/**
 * Where one work item sits on the delivery path: a 10-step track (filled up to the current stage) + the stage name.
 * Current-stage colour carries meaning: amber = waiting on a person, blue = agents working, green = done.
 * Closed items (rolled back / rejected / cancelled) show an empty track and the reason in words.
 */
import { HUMAN_GATES, PIPELINE, STAGE_LABEL, isClosed, pipelineIndex, type WorkStatus } from '@/lib/work';

const BUILD = new Set(['planned', 'in_progress', 'verifying', 'releasing']);

function currentColor(status: string): string {
  if (status === 'done') return 'bg-emerald-600 dark:bg-emerald-400';
  if (HUMAN_GATES.has(status)) return 'bg-amber-500 dark:bg-amber-400';
  if (BUILD.has(status)) return 'bg-brand-600 dark:bg-brand-400';
  return 'bg-zinc-700 dark:bg-zinc-200';
}

export function StageTrack({ status }: { status: string }) {
  const at = pipelineIndex(status);
  const closed = isClosed(status);
  const label = STAGE_LABEL[status as WorkStatus] ?? status;
  return (
    <div className="min-w-0">
      <div className="flex gap-0.5" aria-hidden>
        {PIPELINE.map((s, i) => (
          <span key={s} className={`h-1.5 flex-1 rounded-full ${at === null ? 'bg-zinc-200 dark:bg-zinc-700' : i < at ? 'bg-zinc-400 dark:bg-zinc-500' : i === at ? currentColor(status) : 'bg-zinc-200 dark:bg-zinc-700'}`} />
        ))}
      </div>
      <p className="mt-1.5 truncate text-[13px]">
        <span className={closed ? (status === 'cancelled' ? 'text-zinc-500 dark:text-zinc-400' : 'text-red-700 dark:text-red-400') : ''}>{label}</span>
        {HUMAN_GATES.has(status) ? <span className="text-amber-700 dark:text-amber-400">, needs a person</span> : null}
        {at !== null && status !== 'done' ? <span className="sr-only">, step {at + 1} of {PIPELINE.length}</span> : null}
      </p>
    </div>
  );
}
