'use client';
/**
 * Project settings actions: edit (lead / admin) and delete (admin). Deleting runs on the platform in the background
 * (work/project-purge.ts): running work is stopped, deployments, previews, sandboxes, workspaces, source code, AI
 * memory, stored files and every row the project created are removed; only the tenant audit trail keeps a record.
 * This browser's conversations of the project and its sidebar pin are removed when the deletion finishes.
 */
import { AlertTriangle, Check, Loader2, Minus, Pencil, Trash2, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { forgetProjectLocally } from '@/components/workspace/store';
import { trpc } from '@/lib/trpc/react';

const RISK = ['T0', 'T1', 'T2', 'T3', 'T4'] as const;
const POLICIES = ['standard'];

export function EditProjectForm({ projectId, name, policyProfile, defaultRiskFloor }: { projectId: string; name: string; policyProfile: string; defaultRiskFloor: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [v, setV] = useState({ name, policyProfile, defaultRiskFloor });
  const update = trpc.projects.update.useMutation({ onSuccess: () => { setOpen(false); router.refresh(); } });
  const dirty = v.name.trim() !== name || v.policyProfile !== policyProfile || v.defaultRiskFloor !== defaultRiskFloor;
  const ids = { name: useId(), policy: useId(), risk: useId() };
  const policies = POLICIES.includes(policyProfile) ? POLICIES : [policyProfile, ...POLICIES];
  // Projects list → "Edit" links here with #edit
  useEffect(() => { if (window.location.hash === '#edit') setOpen(true); }, []);

  if (!open) {
    return (
      <button type="button" className="btn-secondary mt-4" onClick={() => { setV({ name, policyProfile, defaultRiskFloor }); update.reset(); setOpen(true); }}>
        <Pencil className="size-3.5" aria-hidden />Edit project
      </button>
    );
  }
  return (
    <form id="edit" className="mt-4 space-y-3 border-t border-line pt-4 dark:border-line-dark"
      onSubmit={(e) => {
        e.preventDefault();
        if (!dirty || !v.name.trim() || !v.policyProfile) return;
        update.mutate({ id: projectId, patch: {
          ...(v.name.trim() !== name ? { name: v.name.trim() } : {}),
          ...(v.policyProfile !== policyProfile ? { policyProfile: v.policyProfile } : {}),
          ...(v.defaultRiskFloor !== defaultRiskFloor ? { defaultRiskFloor: v.defaultRiskFloor as (typeof RISK)[number] } : {}),
        } });
      }}>
      <div>
        <label htmlFor={ids.name} className="mb-1 block text-label font-medium">Name</label>
        <input id={ids.name} value={v.name} maxLength={200} required autoFocus onChange={(e) => setV({ ...v, name: e.target.value })} className="w-full" />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label htmlFor={ids.policy} className="mb-1 block text-label font-medium">Policy</label>
          <input id={ids.policy} value={v.policyProfile} maxLength={64} required list={`${ids.policy}-l`} onChange={(e) => setV({ ...v, policyProfile: e.target.value.trim() })} className="w-full" />
          <datalist id={`${ids.policy}-l`}>{policies.map((p) => <option key={p} value={p} />)}</datalist>
        </div>
        <div>
          <label htmlFor={ids.risk} className="mb-1 block text-label font-medium">Risk floor</label>
          <select id={ids.risk} value={v.defaultRiskFloor} onChange={(e) => setV({ ...v, defaultRiskFloor: e.target.value })} className="w-full">
            {RISK.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
          <p className="muted mt-1 text-caption">New tasks never run below this tier.</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className="btn" disabled={!dirty || !v.name.trim() || update.isPending}>{update.isPending ? 'Saving…' : 'Save'}</button>
        <button type="button" className="btn-ghost" onClick={() => setOpen(false)}>Cancel</button>
        <MutationStatus error={update.error} pending={update.isPending} />
      </div>
    </form>
  );
}

const REMOVED = [
  'Work items, specs, plans, tasks, reviews, evidence and approvals',
  'Source code the agents wrote: workspaces, integration repositories, agent branches and pull requests',
  'Running agents, sandboxes and live previews',
  'Deployed apps on every environment (containers and their volumes)',
  'Architecture documents, knowledge, AI memory and stored files',
  'Your conversations in this project',
];

/** "Danger zone" panel with the delete dialog (admin). */
export function DeleteProjectPanel({ projectId, name, owner }: { projectId: string; name: string; owner: string }) {
  const [open, setOpen] = useState(false);
  return (
    <section id="delete" aria-labelledby="h-danger" className="panel border-red-200 p-4 lg:col-span-2 dark:border-red-900/60">
      <h2 id="h-danger" className="mb-1 text-body font-semibold text-red-700 dark:text-red-400">Delete project</h2>
      <p className="muted max-w-[72ch] text-body">Removes the project and everything it created on the server. This cannot be undone. The audit trail keeps a record that the project existed and who deleted it.</p>
      <button type="button" className="btn mt-4 !bg-red-600 !text-white hover:!bg-red-700" onClick={() => setOpen(true)}>
        <Trash2 className="size-3.5" aria-hidden />Delete project…
      </button>
      {open ? <DeleteDialog projectId={projectId} name={name} owner={owner} onClose={() => setOpen(false)} /> : null}
    </section>
  );
}

function DeleteDialog({ projectId, name, owner, onClose }: { projectId: string; name: string; owner: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [typed, setTyped] = useState('');
  const del = trpc.projects.delete.useMutation();
  const started = del.isSuccess;
  const inputId = useId();
  useEffect(() => { ref.current?.showModal(); }, []);
  const match = typed.trim() === name.trim();

  return (
    <dialog ref={ref} onClose={onClose} onCancel={(e) => { if (started) e.preventDefault(); }}
      className="modal">
      {started ? <DeletionProgress projectId={projectId} owner={owner} /> : (
        <form method="dialog" onSubmit={(e) => { e.preventDefault(); if (match) del.mutate({ id: projectId, confirmName: typed }); }}>
          <div className="modal-header">
            <span className="grid size-10 shrink-0 place-items-center rounded-full bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-400"><AlertTriangle className="size-5" aria-hidden /></span>
            <div className="min-w-0 flex-1">
              <h2 className="text-title-sm font-semibold break-words">Delete {name}?</h2>
              <p className="muted mt-0.5 text-body">This cannot be undone. It permanently removes, from every service:</p>
            </div>
            <button type="button" className="btn-ghost -mt-1 -mr-1 !size-8 !p-0" aria-label="Close" onClick={() => ref.current?.close()}><X className="size-4" aria-hidden /></button>
          </div>
          <div className="modal-body">
            <ul className="space-y-1.5 rounded-xl border border-red-200 bg-red-50/60 p-3 dark:border-red-900/60 dark:bg-red-950/30">
              {REMOVED.map((r) => (
                <li key={r} className="flex gap-2 text-body text-zinc-700 dark:text-zinc-300">
                  <X className="mt-0.5 size-3.5 shrink-0 text-red-600 dark:text-red-400" aria-hidden />{r}
                </li>
              ))}
            </ul>
            <div>
              <label htmlFor={inputId} className="mb-1.5 block text-label">Type <strong className="rounded bg-zinc-100 px-1 font-mono font-semibold select-all dark:bg-white/10">{name}</strong> to confirm</label>
              <input id={inputId} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} autoFocus className="w-full" aria-invalid={typed.length > 0 && !match ? true : undefined} />
            </div>
          </div>
          <div className="modal-footer">
            <span className="mr-auto"><MutationStatus error={del.error} pending={del.isPending} /></span>
            <button type="button" className="btn-secondary" onClick={() => ref.current?.close()}>Cancel</button>
            <button type="submit" className="btn !bg-red-600 !text-white hover:!bg-red-700 disabled:!opacity-50" disabled={!match || del.isPending}>
              <Trash2 className="size-3.5" aria-hidden />{del.isPending ? 'Starting…' : 'Delete project'}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}

/** Live progress of a deletion (also shown on the project page while its status is `deleting`). */
export function DeletionProgress({ projectId, owner }: { projectId: string; owner: string }) {
  const router = useRouter();
  const q = trpc.projects.deletion.useQuery({ id: projectId }, { refetchInterval: (s) => (s.state.data?.status === 'done' || s.state.data?.status === 'failed' ? false : 2000), retry: false });
  const retry = trpc.projects.delete.useMutation({ onSuccess: () => { void q.refetch(); } });
  const v = q.data;
  // the platform forgets a finished deletion when it restarts: "no deletion + project gone" also means done
  const gone = q.isSuccess && v === null;
  const done = v?.status === 'done' || gone;
  const cleaned = useRef(false);
  useEffect(() => {
    if (!done || cleaned.current) return;
    cleaned.current = true;
    forgetProjectLocally(owner, projectId);
    const t = setTimeout(() => { router.push('/projects'); router.refresh(); }, 1500);
    return () => clearTimeout(t);
  }, [done, owner, projectId, router]);

  return (
    <div className="p-5" aria-live="polite">
      <h2 className="mb-1 text-title-sm font-semibold">{done ? 'Project deleted' : v?.status === 'failed' ? 'Deletion stopped' : `Deleting ${v?.name ?? 'project'}…`}</h2>
      <p className="muted mb-4 text-body">{done ? 'Everything the project created has been removed. Taking you back to Projects…' : v?.status === 'failed' ? 'A step failed. Nothing is left half-visible: retry to continue from where it stopped.' : 'You can leave this page: the deletion continues on the server.'}</p>
      {v?.steps.length ? (
        <ol className="space-y-1.5">
          {v.steps.map((s) => (
            <li key={s.key} className="flex items-start gap-2 text-body">
              <span className="mt-0.5 grid size-4 shrink-0 place-items-center">
                {s.state === 'done' ? <Check className="size-4 text-emerald-600" aria-label="done" />
                  : s.state === 'running' ? <Loader2 className="size-4 animate-spin text-zinc-500" aria-label="running" />
                    : s.state === 'failed' ? <X className="size-4 text-red-600" aria-label="failed" />
                      : s.state === 'skipped' ? <Minus className="size-4 text-amber-600" aria-label="skipped" />
                        : <span className="size-1.5 rounded-full bg-zinc-300 dark:bg-zinc-600" aria-label="pending" />}
              </span>
              <span className="min-w-0">
                <span className={s.state === 'pending' ? 'text-zinc-500 dark:text-zinc-400' : ''}>{s.label}</span>
                {s.detail ? <span className="muted block text-caption">{s.detail}</span> : null}
              </span>
            </li>
          ))}
        </ol>
      ) : !done ? <p className="muted flex items-center gap-2 text-body"><Loader2 className="size-4 animate-spin" aria-hidden />Working…</p> : null}
      {v?.warnings.length ? (
        <details className="mt-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-caption dark:border-amber-900/60 dark:bg-amber-950/30">
          <summary className="cursor-pointer font-medium text-amber-800 dark:text-amber-300">{v.warnings.length} note{v.warnings.length === 1 ? '' : 's'}</summary>
          <ul className="mt-2 list-disc space-y-1 pl-4">{v.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
        </details>
      ) : null}
      {v?.status === 'failed' ? (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <p className="text-caption text-red-700 dark:text-red-400">{v.error}</p>
          <button type="button" className="btn ml-auto" disabled={retry.isPending} onClick={() => retry.mutate({ id: projectId, confirmName: v.name })}>{retry.isPending ? 'Retrying…' : 'Retry'}</button>
          <MutationStatus error={retry.error} pending={retry.isPending} />
        </div>
      ) : null}
      {q.error ? <p className="mt-3 text-caption text-red-700 dark:text-red-400">Could not read the progress: {q.error.message}</p> : null}
    </div>
  );
}
