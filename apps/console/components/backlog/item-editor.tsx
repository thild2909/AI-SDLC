'use client';
/** Backlog placement of one work item: priority, value score, parent and requirement dependencies (workItems.update). */
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { LEVEL_LABEL, PARENT_LEVELS, PRIORITIES, PRIORITY_LABEL, type Level, type Priority } from '@/lib/backlog';
import { trpc } from '@/lib/trpc/react';

export interface Candidate { workItemId: string; title: string; level: string }

export function BacklogItemEditor({ workItemId, level, priority, valueScore, parentWorkItemId, dependsOn, candidates }: {
  workItemId: string; level: Level; priority: string | null; valueScore: number | null; parentWorkItemId: string | null; dependsOn: string[];
  /** Other work items of the project (parents / dependency targets). */
  candidates: Candidate[];
}) {
  const router = useRouter();
  const [p, setP] = useState(priority ?? '');
  const [v, setV] = useState(valueScore === null ? '' : String(valueScore));
  const [parent, setParent] = useState(parentWorkItemId ?? '');
  const [deps, setDeps] = useState<string[]>(dependsOn);
  const [msg, setMsg] = useState<string | null>(null);
  const update = trpc.workItems.update.useMutation({ onSuccess: () => { setMsg('Saved.'); router.refresh(); } });
  const others = candidates.filter((c) => c.workItemId !== workItemId);
  const parents = others.filter((c) => (PARENT_LEVELS[level] as readonly string[]).includes(c.level));
  const label = (c: Candidate) => `${LEVEL_LABEL[c.level as Level] ?? c.level}: ${c.title}`;

  function save() {
    setMsg(null);
    const value = v.trim() === '' ? null : Number(v);
    update.mutate({ id: workItemId, patch: {
      priority: p ? (p as Priority) : null, valueScore: value !== null && Number.isFinite(value) ? value : null,
      ...(level !== 'epic' ? { parentWorkItemId: parent || null } : {}), dependsOn: deps,
    } });
  }

  return (
    <div className="grid gap-3 text-sm">
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="flex flex-col gap-1">Priority
          <select value={p} onChange={(e) => setP(e.target.value)}>
            <option value="">Not prioritised</option>
            {PRIORITIES.map((x) => <option key={x} value={x}>{PRIORITY_LABEL[x]}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">Business value
          <input type="number" min={0} max={1000} step="any" value={v} onChange={(e) => setV(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1">Parent
          <select value={parent} onChange={(e) => setParent(e.target.value)} disabled={level === 'epic'}>
            <option value="">{level === 'epic' ? 'None (top level)' : 'None'}</option>
            {parents.map((c) => <option key={c.workItemId} value={c.workItemId}>{label(c)}</option>)}
          </select>
        </label>
      </div>
      <label className="flex flex-col gap-1">Depends on <span className="muted text-xs">hold Ctrl / Cmd to select several; cycles are rejected</span>
        <select multiple size={Math.min(8, Math.max(3, others.length))} value={deps} onChange={(e) => setDeps([...e.target.selectedOptions].map((o) => o.value))}>
          {others.map((c) => <option key={c.workItemId} value={c.workItemId}>{label(c)}</option>)}
        </select>
      </label>
      <div className="flex items-center gap-3">
        <button type="button" className="btn-secondary" disabled={update.isPending} onClick={save}>Save backlog details</button>
        <MutationStatus error={update.error} pending={update.isPending} success={msg} />
      </div>
    </div>
  );
}
