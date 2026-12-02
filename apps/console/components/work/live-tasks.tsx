'use client';
/** Tasks of a work item grouped by team (lib/agents groupByTeam; a team's supervisor task last in its group), refreshed by
 * polling `workItems.get`; selecting a task opens its live event stream + steer. */
import Link from 'next/link';
import { useState } from 'react';
import { Badge, Level } from '@/components/ui';
import { EventStream } from '@/components/tasks/event-stream';
import { groupByTeam } from '@/lib/agents';
import { SteerForm } from '@/components/tasks/steer-form';
import { describeError } from '@/lib/errors';
import { trpc } from '@/lib/trpc/react';
import type { TaskSummary } from '@/lib/trpc/types';

const ACTIVE = new Set(['ready', 'leased', 'running', 'verifying', 'recovering', 'needs_fix', 'checkpointed', 'paused']);

export function LiveTasks({ workItemId, initial, canSteer }: { workItemId: string; initial: TaskSummary[]; canSteer: boolean }) {
  const q = trpc.workItems.get.useQuery({ id: workItemId }, { refetchInterval: 5000, refetchIntervalInBackground: false });
  const tasks = q.data?.tasks ?? initial;
  const [selected, setSelected] = useState<string | null>(() => initial.find((t) => ACTIVE.has(t.status))?.taskId ?? null);
  if (tasks.length === 0) return <p className="muted text-sm">No tasks yet. They appear once the plan is ready.</p>;
  const sel = tasks.find((t) => t.taskId === selected) ?? null;
  return (
    <div className="space-y-4">
      <p className="muted text-xs" aria-live="polite">{q.error ? `Refresh failed: ${describeError(q.error).message}` : q.isFetching ? 'Refreshing…' : 'Auto-refresh every 5s'}</p>
      <div className="-mx-4 overflow-x-auto px-4" role="region" aria-label="Tasks" tabIndex={0}>
        <table className="tbl">
          <thead><tr><th scope="col">Task</th><th scope="col">Role</th><th scope="col">Status</th><th scope="col">Verification</th><th scope="col">Proof</th><th scope="col">SE</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
          {groupByTeam(tasks).map((g) => (
          <tbody key={g.team ?? 'other'}>
            <tr><th scope="colgroup" colSpan={7} className="pt-3 text-left text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">{g.label} <span className="font-normal normal-case">({g.tasks.length})</span></th></tr>
            {g.tasks.map((t) => (
              <tr key={t.taskId} className={t.taskId === selected ? 'bg-hover dark:bg-hover-dark' : ''}>
                <td><Link href={`/tasks/${encodeURIComponent(t.taskId)}`} className="font-medium">{t.title}</Link><div className="mono muted">{t.nodeId}</div></td>
                <td>{t.role ?? '-'}</td>
                <td><Badge value={t.status} /></td>
                <td><Badge value={t.verificationStatus} /></td>
                <td><Level value={t.proofLevel} /></td>
                <td><Level value={t.sideEffectClass} /></td>
                <td>
                  <button type="button" className="btn-secondary !py-0.5 text-xs" aria-pressed={t.taskId === selected} onClick={() => setSelected(t.taskId === selected ? null : t.taskId)}>
                    {t.taskId === selected ? 'Hide events' : 'Events'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
          ))}
        </table>
      </div>
      {sel ? (
        <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
          <div><h3 className="mb-2 text-sm">Live events: {sel.title}</h3><EventStream taskId={sel.taskId} compact /></div>
          <div><h3 className="mb-2 text-sm">Steer</h3>{canSteer ? <SteerForm taskId={sel.taskId} disabled={['completed', 'cancelled', 'failed'].includes(sel.status)} /> : <p className="muted text-sm">Requires member, lead, approver or admin.</p>}</div>
        </div>
      ) : null}
    </div>
  );
}
