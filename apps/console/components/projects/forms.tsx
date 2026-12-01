'use client';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { trpc } from '@/lib/trpc/react';
import type { RouterInputs } from '@/lib/trpc/types';

type CreateProject = RouterInputs['projects']['create'];
type AddRepo = RouterInputs['projects']['addRepository']['repository'];
const TIERS = ['T0', 'T1', 'T2', 'T3', 'T4'] as const;
const PROVIDERS = ['github', 'gitlab', 'bitbucket', 'azure', 'local'] as const;

export function CreateProjectForm() {
  const router = useRouter();
  const create = trpc.projects.create.useMutation({ onSuccess: (p) => router.push(`/projects/${encodeURIComponent(p.projectId)}`) });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const s = (k: string) => String(f.get(k) ?? '').trim() || undefined;
    const input: CreateProject = { name: s('name') ?? '', ...(s('projectId') ? { projectId: s('projectId') } : {}), ...(s('policyProfile') ? { policyProfile: s('policyProfile') } : {}), ...(s('defaultRiskFloor') ? { defaultRiskFloor: s('defaultRiskFloor') as CreateProject['defaultRiskFloor'] } : {}) };
    create.mutate(input);
  }
  return (
    <form onSubmit={submit} className="grid max-w-3xl gap-3 sm:grid-cols-2" aria-label="Create project">
      <label className="flex flex-col gap-1">Name <input name="name" required maxLength={200} /></label>
      <label className="flex flex-col gap-1">Project id (optional) <input name="projectId" pattern="[A-Za-z0-9_.\-]{1,64}" className="font-mono" title="1–64 of A-Z a-z 0-9 _ . -" /></label>
      <label className="flex flex-col gap-1">Policy profile <input name="policyProfile" placeholder="default" /></label>
      <label className="flex flex-col gap-1">Default risk floor
        <select name="defaultRiskFloor" defaultValue=""><option value="">Platform default</option>{TIERS.map((t) => <option key={t}>{t}</option>)}</select>
      </label>
      <div className="flex items-center gap-2 sm:col-span-2"><button className="btn" disabled={create.isPending}>Create project</button><MutationStatus error={create.error} pending={create.isPending} /></div>
    </form>
  );
}

export function AddRepositoryForm({ projectId }: { projectId: string }) {
  const [added, setAdded] = useState<{ repoId: string; externalRef: string; provider: string; defaultBranch: string }[]>([]);
  const add = trpc.projects.addRepository.useMutation({ onSuccess: (r) => setAdded((xs) => [...xs, r]) });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const s = (k: string) => String(f.get(k) ?? '').trim() || undefined;
    const repository: AddRepo = { provider: (s('provider') ?? 'github') as AddRepo['provider'], externalRef: s('externalRef') ?? '', ...(s('defaultBranch') ? { defaultBranch: s('defaultBranch') } : {}), ...(s('appInstallationRef') ? { appInstallationRef: s('appInstallationRef') } : {}) };
    add.mutate({ projectId, repository });
    e.currentTarget.reset();
  }
  return (
    <div className="space-y-3">
      <form onSubmit={submit} className="grid max-w-3xl gap-3 sm:grid-cols-2" aria-label="Add repository">
        <label className="flex flex-col gap-1">Provider <select name="provider" defaultValue="github">{PROVIDERS.map((p) => <option key={p}>{p}</option>)}</select></label>
        <label className="flex flex-col gap-1">External ref <input name="externalRef" required placeholder="org/repo" className="font-mono" /></label>
        <label className="flex flex-col gap-1">Default branch <input name="defaultBranch" placeholder="main" /></label>
        <label className="flex flex-col gap-1">App installation ref <input name="appInstallationRef" /></label>
        <div className="flex items-center gap-2 sm:col-span-2"><button className="btn" disabled={add.isPending}>Add repository</button><MutationStatus error={add.error} pending={add.isPending} /></div>
      </form>
      {added.length ? <ul className="text-sm">{added.map((r) => <li key={r.repoId}>Added <span className="mono">{r.provider}:{r.externalRef}</span> ({r.defaultBranch}) · <span className="mono">{r.repoId}</span></li>)}</ul> : null}
    </div>
  );
}
