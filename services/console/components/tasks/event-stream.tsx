'use client';
/**
 * Live task events via polling `tasks.events({ id, after })` (the platform offers polling instead of SSE).
 * Payloads are untrusted data and only ever rendered as text.
 */
import { useEffect, useRef, useState } from 'react';
import { appendEvents, formatEvent, type EventLine } from '@/lib/events';
import { describeError } from '@/lib/errors';
import { trpc } from '@/lib/trpc/react';

const TONE: Record<EventLine['tone'], string> = {
  ok: 'text-emerald-700 dark:text-emerald-300', bad: 'text-red-700 dark:text-red-300', warn: 'text-amber-700 dark:text-amber-300', info: 'text-slate-700 dark:text-slate-300',
};

export function EventStream({ taskId, intervalMs = 3000, max = 500, compact = false }: { taskId: string; intervalMs?: number; max?: number; compact?: boolean }) {
  const [after, setAfter] = useState(0);
  const [lines, setLines] = useState<EventLine[]>([]);
  const [paused, setPaused] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  useEffect(() => { setAfter(0); setLines([]); }, [taskId]);

  const q = trpc.tasks.events.useQuery({ id: taskId, after }, { refetchInterval: paused ? false : intervalMs, refetchIntervalInBackground: false, staleTime: 0 });
  useEffect(() => {
    const items = q.data?.items;
    if (!items?.length) return;
    setLines((buf) => appendEvents(buf, items.map((e, i) => formatEvent(e, `${taskId}:${e.seq ?? after + i}`)), max));
    const lastSeq = items[items.length - 1]?.seq;
    if (typeof lastSeq === 'number' && lastSeq > after) setAfter(lastSeq);
  }, [q.data, taskId, after, max]);
  useEffect(() => { if (!paused) bottom.current?.scrollIntoView({ block: 'nearest' }); }, [lines.length, paused]);

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        <span aria-live="polite" className="muted">{paused ? 'Paused' : q.isFetching ? 'Polling…' : `Live · every ${intervalMs / 1000}s`} · {lines.length} events · after seq {after}</span>
        <button type="button" className="btn-secondary !px-2 !py-0.5 text-xs" onClick={() => setPaused((p) => !p)} aria-pressed={paused}>{paused ? 'Resume' : 'Pause'}</button>
      </div>
      {q.error ? <p role="alert" className="mb-2 text-sm text-red-700 dark:text-red-300">{describeError(q.error).title}: {describeError(q.error).message}</p> : null}
      <div className={`${compact ? 'max-h-64' : 'max-h-[32rem]'} overflow-y-auto rounded-md bg-slate-100 p-2 font-mono text-xs dark:bg-slate-950`} role="log" aria-label={`Events of task ${taskId}`} tabIndex={0}>
        {lines.length === 0 ? <p className="muted p-2">{q.isLoading ? 'Loading events…' : 'No events yet.'}</p> : (
          <ol className="space-y-0.5">
            {lines.map((l) => (
              <li key={l.id} className="grid grid-cols-[4.5rem_minmax(8rem,14rem)_1fr] gap-2">
                <span className="muted">{l.time}</span>
                <span className="truncate font-semibold" title={l.type}>{l.type}</span>
                <span className={`break-words ${TONE[l.tone]}`}>{l.summary} <span className="muted">· {l.actor}</span></span>
              </li>
            ))}
          </ol>
        )}
        <div ref={bottom} />
      </div>
    </div>
  );
}
