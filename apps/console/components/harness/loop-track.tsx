/**
 * Where an agent session is in its run loop: Observe → Reason → Act → Verify → Attribute → Recover.
 * Six short segments, the current phase filled (blue while working, amber in Recover), earlier phases grey.
 * Idle / done sessions show an empty track with the word, so a queued session never looks mid-loop.
 */
import { LOOP_PHASES, phaseIndex, phaseLabel } from '@/lib/harness';

export function LoopTrack({ phase, live }: { phase: string | null | undefined; live: boolean }) {
  const at = phaseIndex(phase);
  return (
    <div className="min-w-0">
      <div className="flex gap-0.5" aria-hidden>
        {LOOP_PHASES.map((p, i) => (
          <span key={p} className={`h-1.5 flex-1 rounded-full ${at < 0 ? 'bg-zinc-200 dark:bg-zinc-700'
            : i < at ? 'bg-zinc-400 dark:bg-zinc-500'
              : i === at ? (p === 'recover' ? 'bg-amber-500 dark:bg-amber-400' : 'bg-brand-600 dark:bg-brand-400')
                : 'bg-zinc-200 dark:bg-zinc-700'} ${i === at && live ? 'motion-safe:animate-pulse' : ''}`} />
        ))}
      </div>
      <p className="mt-1.5 truncate text-[13px] text-zinc-600 dark:text-zinc-400">
        {phaseLabel(phase)}
        {at >= 0 ? <span className="sr-only">, step {at + 1} of {LOOP_PHASES.length} of the agent loop</span> : null}
      </p>
    </div>
  );
}
