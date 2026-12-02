'use client';
/** Tasks of a work item grouped by team (lib/agents groupByTeam; a team's supervisor task last in its group), refreshed by
 * polling `workItems.get`; selecting a task opens its live event stream + steer below the list. */
import { ChevronDown, ChevronRight } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Badge, Level } from '@/components/ui';
import { ProgressRing, StatusIcon } from '@/components/issues/icons';
import { EventStream } from '@/components/tasks/event-stream';
import { groupByTeam } from '@/lib/agents';
import { SteerForm } from '@/components/tasks/steer-form';
import { describeError } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { trpc } from '@/lib/trpc/react';
import type { TaskSummary } from '@/lib/trpc/types';

const ACTIVE = new Set(['ready', 'leased', 'running', 'verifying', 'recovering', 'needs_fix', 'checkpointed', 'paused']);
const ENDED = new Set(['completed', 'cancelled', 'failed']);

export function LiveTasks({ workItemId, initial, canSteer }: { workItemId: string; initial: TaskSummary[]; canSteer: boolean }) {
  const q = trpc.workItems.get.useQuery({ id: workItemId }, { refetchInterval: 5000, refetchIntervalInBackground: false });
  const tasks = q.data?.tasks ?? initial;
  const [selected, setSelected] = useState<string | null>(() => initial.find((t) => ACTIVE.has(t.status))?.taskId ?? null);
  if (tasks.length === 0) return <p className="muted text-body">No tasks yet. They appear once the plan is ready.</p>;
  const done = tasks.filter((t) => t.status === 'completed').length;
  return (
    <div className="space-y-5">
      {q.error ? <p role="alert" className="text-body text-red-700 dark:text-red-400">Refresh failed: {describeError(q.error).message}</p> : null}
      <p className="flex items-center gap-2 text-caption text-zinc-500 dark:text-zinc-400">
        <span className="inline-flex h-5 items-center gap-1.5 rounded-full bg-zinc-100 px-2 dark:bg-white/[0.08]"><ProgressRing done={done} total={tasks.length} className="size-3" /><span className="text-micro font-medium tabular-nums text-ink dark:text-zinc-100">{done}/{tasks.length}</span></span>
        done · updates every few seconds
      </p>
      {groupByTeam(tasks).map((g) => (
        <section key={g.team ?? 'other'} aria-label={g.label}>
          <h3 className="mb-1.5 flex items-center gap-2 px-1 text-caption font-semibold">{g.label}<span className="font-normal tabular-nums text-zinc-500 dark:text-zinc-400">{g.tasks.length}</span></h3>
          <ul className="divide-y divide-line/70 overflow-hidden rounded-lg border border-line bg-canvas dark:divide-line-dark dark:border-line-dark dark:bg-canvas-dark">
            {g.tasks.map((t) => {
              const open = t.taskId === selected;
              return (
                <li key={t.taskId}>
                  <div className={`group flex min-h-9 items-center gap-2 px-2 py-1.5 transition-colors hover:bg-hover dark:hover:bg-hover-dark ${open ? 'bg-hover dark:bg-hover-dark' : ''}`}>
                    <button type="button" aria-expanded={open} aria-label={open ? 'Hide live events' : 'Show live events'}
                      onClick={() => setSelected(open ? null : t.taskId)}
                      className="grid size-6 shrink-0 place-items-center rounded-md text-zinc-400 hover:bg-zinc-200/70 hover:text-ink dark:hover:bg-white/10 dark:hover:text-zinc-50">
                      {open ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
                    </button>
                    <StatusIcon status={t.status} scope="task" className="size-[15px]" />
                    <span className="w-16 shrink-0 truncate font-mono text-caption text-zinc-500 dark:text-zinc-400" title={t.nodeId}>{t.nodeId}</span>
                    <Link href={`/tasks/${encodeURIComponent(t.taskId)}`} className="min-w-0 flex-1 truncate text-body font-medium text-ink no-underline hover:underline dark:text-zinc-100" title={t.title}>{t.title}</Link>
                    <span className="hidden shrink-0 text-caption text-zinc-500 sm:inline dark:text-zinc-400">{t.role ? humanize(t.role) : 'No role'}</span>
                    <span className="flex shrink-0 items-center gap-1">
                      {t.verificationStatus && t.verificationStatus !== t.status ? <span title="Verification"><Badge value={t.verificationStatus} /></span> : null}
                      {t.proofLevel ? <Level value={t.proofLevel} title="Proof level" /> : null}
                      {t.sideEffectClass ? <Level value={t.sideEffectClass} title="Side-effect class" /> : null}
                    </span>
                  </div>
                  {t.description ? <p className={`-mt-1 pr-3 pb-2 pl-[4.75rem] text-caption text-zinc-500 dark:text-zinc-400 ${open ? 'whitespace-pre-line' : 'line-clamp-1'}`}>{t.description}</p> : null}
                  {open ? (
                    <div className="grid gap-5 border-t border-line bg-zinc-50/60 px-4 py-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] dark:border-line-dark dark:bg-white/[0.02]">
                      <div className="min-w-0"><p className="eyebrow mb-2">Live events</p><EventStream taskId={t.taskId} compact /></div>
                      <div className="min-w-0">
                        <p className="eyebrow mb-2">Steer the agent</p>
                        {canSteer ? <SteerForm taskId={t.taskId} disabled={ENDED.has(t.status)} /> : <p className="muted text-body">You need the member role or higher.</p>}
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
