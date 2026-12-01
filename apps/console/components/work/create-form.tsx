'use client';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { trpc } from '@/lib/trpc/react';
import type { CreateWorkItemInput } from '@/lib/trpc/types';

const KINDS = ['feature', 'bug', 'refactor', 'chore', 'spike', 'incident'] as const;
const TIERS = ['T0', 'T1', 'T2', 'T3', 'T4'] as const;
const AUTONOMY = ['L0', 'L1', 'L2', 'L3', 'L4'] as const;

export function CreateWorkItemForm({ projects, defaultProjectId }: { projects: { id: string; name: string; floor: string }[]; defaultProjectId?: string | undefined }) {
  const router = useRouter();
  const create = trpc.workItems.create.useMutation({ onSuccess: (wi) => router.push(`/work/${encodeURIComponent(wi.workItemId)}`) });
  const [projectId, setProjectId] = useState(defaultProjectId && projects.some((p) => p.id === defaultProjectId) ? defaultProjectId : projects[0]!.id);
  const floor = projects.find((p) => p.id === projectId)?.floor;

  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const s = (k: string) => { const v = String(f.get(k) ?? '').trim(); return v || undefined; };
    const paths = (s('touchedPaths') ?? '').split(/\r?\n/).map((p) => p.trim()).filter(Boolean);
    const input: CreateWorkItemInput = {
      projectId, kind: (s('kind') ?? 'feature') as CreateWorkItemInput['kind'], title: s('title') ?? '',
      ...(s('description') ? { description: s('description') } : {}),
      ...(s('riskTier') ? { riskTier: s('riskTier') as CreateWorkItemInput['riskTier'] } : {}),
      ...(s('autonomy') ? { autonomy: s('autonomy') as CreateWorkItemInput['autonomy'] } : {}),
      ...(paths.length ? { touchedPaths: paths } : {}),
      ...(s('repoRef') ? { repoRef: s('repoRef') } : {}),
      ...(s('baseCommit') ? { baseCommit: s('baseCommit') } : {}),
    };
    create.mutate(input);
  }

  return (
    <form onSubmit={submit} className="card grid max-w-3xl gap-4" aria-label="Create work item">
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="flex flex-col gap-1">Project
          <select name="projectId" value={projectId} onChange={(e) => setProjectId(e.target.value)} required>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">Kind
          <select name="kind" defaultValue="feature">{KINDS.map((k) => <option key={k}>{k}</option>)}</select>
        </label>
      </div>
      <label className="flex flex-col gap-1">Title <input name="title" required maxLength={500} /></label>
      <label className="flex flex-col gap-1">Description <textarea name="description" rows={6} maxLength={20000} /></label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="flex flex-col gap-1">Risk tier
          <select name="riskTier" defaultValue="" aria-describedby="tier-help">
            <option value="">Auto (rule-based floor)</option>
            {TIERS.map((t) => <option key={t}>{t}</option>)}
          </select>
          <span id="tier-help" className="muted text-xs">Project floor {floor ?? '-'}; a requested tier below the rule-based floor is raised.</span>
        </label>
        <label className="flex flex-col gap-1">Autonomy
          <select name="autonomy" defaultValue="" aria-describedby="aut-help">
            <option value="">Default for tier</option>
            {AUTONOMY.map((a) => <option key={a}>{a}</option>)}
          </select>
          <span id="aut-help" className="muted text-xs">Capped by the tier&apos;s maximum autonomy.</span>
        </label>
      </div>
      <label className="flex flex-col gap-1">Touched paths <span className="muted text-xs">one per line. Used to set the risk tier (auth, payment, migrations, secrets…)</span>
        <textarea name="touchedPaths" rows={3} className="font-mono" />
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="flex flex-col gap-1">Repository ref <input name="repoRef" /></label>
        <label className="flex flex-col gap-1">Base commit <input name="baseCommit" className="font-mono" /></label>
      </div>
      <div className="flex items-center gap-3">
        <button className="btn" disabled={create.isPending}>Create work item</button>
        <MutationStatus error={create.error} pending={create.isPending} />
      </div>
    </form>
  );
}
