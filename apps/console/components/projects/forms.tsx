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
export const PROVIDER_LABEL: Record<(typeof PROVIDERS)[number], string> = { github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket', azure: 'Azure DevOps', local: 'Local path' };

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
    // Claude-style: only the name is asked for; platform settings keep their defaults unless opened under "Advanced".
    <form onSubmit={submit} className="grid max-w-xl gap-4" aria-label="Create project">
      <label className="flex flex-col gap-1.5 text-sm font-medium">What are you working on?
        <input name="name" required maxLength={200} autoFocus placeholder="Name your project" className="font-normal" />
      </label>
      <details className="text-sm">
        <summary className="muted cursor-pointer select-none">Advanced settings</summary>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1">Project id (optional) <input name="projectId" pattern="[A-Za-z0-9_.\-]{1,64}" className="font-mono" title="1–64 of A-Z a-z 0-9 _ . -" /></label>
          <label className="flex flex-col gap-1">Policy profile <input name="policyProfile" placeholder="standard" /></label>
          <label className="flex flex-col gap-1">Default risk floor
            <select name="defaultRiskFloor" defaultValue=""><option value="">T1 (platform default)</option>{TIERS.map((t) => <option key={t}>{t}</option>)}</select>
          </label>
        </div>
      </details>
      <div className="flex items-center gap-2"><button className="btn" disabled={create.isPending}>Create project</button><MutationStatus error={create.error} pending={create.isPending} /></div>
    </form>
  );
}

/** Connect a repository; the server-rendered list on the project page refreshes on success. */
export function AddRepositoryForm({ projectId, open = false }: { projectId: string; open?: boolean }) {
  const router = useRouter();
  const [added, setAdded] = useState<string | null>(null);
  const add = trpc.projects.addRepository.useMutation({ onSuccess: (r) => { setAdded(r.externalRef); router.refresh(); } });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const s = (k: string) => String(f.get(k) ?? '').trim() || undefined;
    const repository: AddRepo = { provider: (s('provider') ?? 'github') as AddRepo['provider'], externalRef: s('externalRef') ?? '', ...(s('defaultBranch') ? { defaultBranch: s('defaultBranch') } : {}), ...(s('appInstallationRef') ? { appInstallationRef: s('appInstallationRef') } : {}) };
    setAdded(null);
    add.mutate({ projectId, repository });
    e.currentTarget.reset();
  }
  return (
    <details open={open} className="group text-sm">
      <summary className="cursor-pointer list-none text-brand-700 select-none hover:underline dark:text-brand-400">Connect a repository</summary>
      <form onSubmit={submit} className="mt-3 grid gap-3" aria-label="Connect a repository">
        <div className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-2">
          <label className="flex flex-col gap-1 text-xs">Provider <select name="provider" defaultValue="github">{PROVIDERS.map((p) => <option key={p} value={p}>{PROVIDER_LABEL[p]}</option>)}</select></label>
          <label className="flex flex-col gap-1 text-xs">Repository <input name="externalRef" required placeholder="org/repo" className="font-mono" /></label>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1 text-xs">Default branch <input name="defaultBranch" placeholder="main" /></label>
          <label className="flex flex-col gap-1 text-xs">App installation <input name="appInstallationRef" placeholder="Optional" /></label>
        </div>
        <div className="flex flex-wrap items-center gap-2"><button className="btn" disabled={add.isPending}>Connect repository</button><MutationStatus error={add.error} pending={add.isPending} success={added ? `Connected ${added}.` : null} /></div>
      </form>
    </details>
  );
}
