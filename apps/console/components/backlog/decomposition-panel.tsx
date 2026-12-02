'use client';
/**
 * Product Agent decomposition of an epic / feature (human in the loop): "Propose" asks the agent for child features /
 * stories (nothing is created), the reviewer selects and edits proposals, then accepts (children are created through
 * the normal intake rules, dependencies first) or dismisses the proposal.
 */
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { LEVEL_LABEL, PRIORITIES, PRIORITY_LABEL, type Level, type Priority } from '@/lib/backlog';
import { trpc } from '@/lib/trpc/react';

export interface ProposalItemView {
  ref: string; kind: string; title: string; description: string; priority: string; valueScore: number; acceptanceCriteria: string[]; dependsOn: string[]; rationale: string;
}
export interface DecompositionView {
  proposalId: string; status: string; childLevel: string; decidedBy: string; agentRunId: string; items: ProposalItemView[]; notes: string[];
  createdBy: string; createdAt: string; createdItems: Record<string, string>;
}
interface Edit { title: string; priority: Priority }

export function DecompositionPanel({ workItemId, level, proposals, canWrite }: { workItemId: string; level: Level; proposals: DecompositionView[]; canWrite: boolean }) {
  const router = useRouter();
  const open = proposals.find((p) => p.status === 'proposed') ?? null;
  const childLevel: Level = level === 'epic' ? 'feature' : 'story';
  const [selected, setSelected] = useState<string[]>(() => open?.items.filter((i) => !open.createdItems[i.ref]).map((i) => i.ref) ?? []);
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  const [msg, setMsg] = useState<string | null>(null);
  const reset = (p: DecompositionView | null) => { setSelected(p?.items.filter((i) => !p.createdItems[i.ref]).map((i) => i.ref) ?? []); setEdits({}); };
  const propose = trpc.backlog.decompose.useMutation({ onSuccess: (p) => { reset(p as DecompositionView); setMsg(`${p.items.length} ${LEVEL_LABEL[p.childLevel as Level]?.toLowerCase() ?? 'item'}(s) proposed.`); router.refresh(); } });
  const accept = trpc.backlog.acceptDecomposition.useMutation({ onSuccess: (r) => { setMsg(`Created ${r.created.length} item(s).`); router.refresh(); } });
  const dismiss = trpc.backlog.dismissDecomposition.useMutation({ onSuccess: () => { setMsg('Proposal dismissed.'); reset(null); router.refresh(); } });
  const busy = propose.isPending || accept.isPending || dismiss.isPending;
  const edit = (i: ProposalItemView): Edit => edits[i.ref] ?? { title: i.title, priority: (PRIORITIES as readonly string[]).includes(i.priority) ? (i.priority as Priority) : 'should' };
  const setEdit = (i: ProposalItemView, e: Partial<Edit>) => setEdits((m) => ({ ...m, [i.ref]: { ...edit(i), ...e } }));
  const toggle = (ref: string) => setSelected((s) => (s.includes(ref) ? s.filter((x) => x !== ref) : [...s, ref]));

  function doAccept() {
    if (!open) return;
    setMsg(null);
    const changed = Object.fromEntries(selected.flatMap((ref) => {
      const item = open.items.find((i) => i.ref === ref); const e = edits[ref];
      if (!item || !e) return [];
      const patch = { ...(e.title.trim() && e.title.trim() !== item.title ? { title: e.title.trim() } : {}), ...(e.priority !== item.priority ? { priority: e.priority } : {}) };
      return Object.keys(patch).length ? [[ref, patch]] : [];
    }));
    accept.mutate({ id: workItemId, proposalId: open.proposalId, items: selected, ...(Object.keys(changed).length ? { edits: changed } : {}) });
  }

  return (
    <div className="space-y-3 text-sm">
      <p className="muted">The Product Agent proposes {childLevel === 'feature' ? 'features' : 'stories'} from this {level}&apos;s goal and requirement sources. Nothing is created until you accept; accepted stories go through the normal intake (dependencies hold them until done).</p>
      {canWrite && !open ? (
        <div className="flex items-center gap-3">
          <button type="button" className="btn" disabled={busy} onClick={() => { setMsg(null); propose.mutate({ id: workItemId }); }}>Propose {childLevel === 'feature' ? 'features' : 'stories'}</button>
          <MutationStatus error={propose.error ?? dismiss.error} pending={propose.isPending} success={msg} />
        </div>
      ) : null}
      {open ? (
        <div className="panel space-y-3 px-4 py-3">
          <p className="muted text-xs">Proposal <span className="mono">{open.proposalId}</span> · {open.decidedBy === 'model' ? 'Product Agent (model)' : 'rule fallback (bullets / headings)'}{open.agentRunId ? <> · run <span className="mono">{open.agentRunId}</span></> : null}</p>
          {open.notes.length ? <ul className="muted list-disc pl-5 text-xs">{open.notes.map((n, k) => <li key={k}>{n}</li>)}</ul> : null}
          <ol className="space-y-3">
            {open.items.map((i) => {
              const created = open.createdItems[i.ref];
              const e = edit(i);
              return (
                <li key={i.ref} className="border-b border-zinc-100 pb-3 last:border-0 dark:border-zinc-800">
                  <div className="flex flex-wrap items-center gap-2">
                    <input type="checkbox" aria-label={`Select ${i.ref}`} checked={!!created || selected.includes(i.ref)} disabled={!canWrite || !!created || busy} onChange={() => toggle(i.ref)} />
                    <span className="mono text-xs">{i.ref}</span>
                    {canWrite && !created ? (
                      <input className="min-w-0 flex-1" value={e.title} aria-label={`Title of ${i.ref}`} onChange={(ev) => setEdit(i, { title: ev.target.value })} />
                    ) : <strong className="font-medium">{i.title}</strong>}
                    {canWrite && !created ? (
                      <select value={e.priority} aria-label={`Priority of ${i.ref}`} onChange={(ev) => setEdit(i, { priority: ev.target.value as Priority })}>
                        {PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
                      </select>
                    ) : <span>{PRIORITY_LABEL[i.priority as Priority] ?? i.priority}</span>}
                    <span className="muted text-xs">value {Math.round(i.valueScore * 100)}</span>
                    {created ? <span className="text-xs text-emerald-700 dark:text-emerald-300">created <span className="mono">{created}</span></span> : null}
                  </div>
                  {i.description ? <p className="mt-1">{i.description}</p> : null}
                  {i.acceptanceCriteria.length ? <ul className="mt-1 list-disc pl-5 text-xs">{i.acceptanceCriteria.map((a, k) => <li key={k}>{a}</li>)}</ul> : null}
                  {i.dependsOn.length ? <p className="muted mt-1 text-xs">depends on {i.dependsOn.join(', ')}</p> : null}
                  {i.rationale ? <p className="muted mt-1 text-xs">{i.rationale}</p> : null}
                </li>
              );
            })}
          </ol>
          {canWrite ? (
            <div className="flex flex-wrap items-center gap-3">
              <button type="button" className="btn" disabled={busy || selected.length === 0} onClick={doAccept}>Accept {selected.length} selected</button>
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => { setMsg(null); dismiss.mutate({ id: workItemId, proposalId: open.proposalId }); }}>Dismiss</button>
              <MutationStatus error={accept.error ?? dismiss.error} pending={accept.isPending || dismiss.isPending} success={msg} />
            </div>
          ) : null}
        </div>
      ) : null}
      {proposals.filter((p) => p.status !== 'proposed').length ? (
        <p className="muted text-xs">Earlier proposals: {proposals.filter((p) => p.status !== 'proposed').map((p) => `${p.status} (${Object.keys(p.createdItems).length} created)`).join(', ')}</p>
      ) : null}
    </div>
  );
}
