'use client';
/** Tasks of a work item grouped by team (lib/agents groupByTeam; a team's supervisor task last in its group), refreshed by
 * polling `workItems.get`; selecting a task opens its live event stream + steer below the list. */
import { ChevronDown, ChevronRight } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Badge, Level } from '@/components/ui';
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
  if (tasks.length === 0) return <p className="muted text-sm">No tasks yet. They appear once the plan is ready.</p>;
  return (
    <div className="space-y-6">
      {q.error ? <p role="alert" className="text-sm text-red-700 dark:text-red-400">Refresh failed: {describeError(q.error).message}</p> : null}
      {groupByTeam(tasks).map((g) => (
        <section key={g.team ?? 'other'} aria-label={g.label}>
          <h3 className="mb-2 flex items-center gap-2 text-[13px] text-zinc-600 dark:text-zinc-300">{g.label}<span className="count">{g.tasks.length}</span></h3>
          <ul className="panel divide-y divide-line overflow-hidden dark:divide-line-dark">
            {g.tasks.map((t) => {
              const open = t.taskId === selected;
              return (
                <li key={t.taskId}>
                  <div className={`flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 ${open ? 'bg-zinc-50 dark:bg-white/[0.03]' : ''}`}>
                    <button type="button" aria-expanded={open} aria-label={open ? 'Hide live events' : 'Show live events'}
                      onClick={() => setSelected(open ? null : t.taskId)}
                      className="btn-ghost -ml-1.5 !p-1">
                      {open ? <ChevronDown className="size-4" aria-hidden /> : <ChevronRight className="size-4" aria-hidden />}
                    </button>
                    <div className="min-w-0 flex-1 basis-60">
                      <Link href={`/tasks/${encodeURIComponent(t.taskId)}`} className="font-medium text-ink dark:text-zinc-100">{t.title}</Link>
                      <p className="muted truncate text-xs">{t.role ? humanize(t.role) : 'No role'} · <span className="font-mono">{t.nodeId}</span></p>
                      {t.description ? <p className={`mt-1 text-[13px] text-zinc-600 dark:text-zinc-300 ${open ? 'whitespace-pre-line' : 'line-clamp-2'}`}>{t.description}</p> : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge value={t.status} />
                      {t.verificationStatus && t.verificationStatus !== t.status ? <span title="Verification"><Badge value={t.verificationStatus} /></span> : null}
                      {t.proofLevel ? <Level value={t.proofLevel} title="Proof level" /> : null}
                      {t.sideEffectClass ? <Level value={t.sideEffectClass} title="Side-effect class" /> : null}
                    </div>
                  </div>
                  {open ? (
                    <div className="grid gap-5 border-t border-line bg-zinc-50/60 px-4 py-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] dark:border-line-dark dark:bg-white/[0.02]">
                      <div className="min-w-0"><p className="eyebrow mb-2">Live events</p><EventStream taskId={t.taskId} compact /></div>
                      <div className="min-w-0">
                        <p className="eyebrow mb-2">Steer the agent</p>
                        {canSteer ? <SteerForm taskId={t.taskId} disabled={ENDED.has(t.status)} /> : <p className="muted text-sm">You need the member role or higher.</p>}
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
