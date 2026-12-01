'use client';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { trpc } from '@/lib/trpc/react';

type Source = 'harness' | 'github' | 'manual';

/** Create a change set: from a task's harness workspace diff, from a GitHub PR (Tool Gateway), or a pasted unified diff. */
export function NewChangeSet() {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<Source>('harness');
  const [taskId, setTaskId] = useState('');
  const [projectId, setProjectId] = useState('');
  const [repo, setRepo] = useState('');
  const [number, setNumber] = useState('');
  const [title, setTitle] = useState('');
  const [diff, setDiff] = useState('');
  const go = (id: string) => router.push(`/reviews/${encodeURIComponent(id)}`);
  const harness = trpc.reviews.ingestHarness.useMutation({ onSuccess: (r) => go(r.changeSet.changeSetId) });
  const pr = trpc.reviews.ingestPullRequest.useMutation({ onSuccess: (r) => go(r.changeSet.changeSetId) });
  const manual = trpc.reviews.createManual.useMutation({ onSuccess: (r) => go(r.changeSet.changeSetId) });
  const pending = harness.isPending || pr.isPending || manual.isPending;
  const scope = { ...(taskId.trim() ? { taskId: taskId.trim() } : {}), ...(projectId.trim() ? { projectId: projectId.trim() } : {}) };
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (source === 'harness') harness.mutate({ taskId: taskId.trim() });
    else if (source === 'github') pr.mutate({ repo: repo.trim(), number: Number(number), ...scope });
    else manual.mutate({ title: title.trim(), unifiedDiff: diff, ...scope });
  };
  return (
    <div className="flex flex-col items-end gap-2">
      <button type="button" className="btn" aria-expanded={open} aria-controls="new-change-set" onClick={() => setOpen((v) => !v)}>New change set</button>
      {open ? (
        <form id="new-change-set" onSubmit={submit} className="w-full max-w-2xl space-y-3 border-l-[3px] border-ink pl-5 text-left dark:border-white" aria-label="New change set">
          <fieldset className="flex flex-wrap gap-3">
            <legend className="mb-2 text-sm font-medium">Where does the change come from?</legend>
            {([['harness', 'An agent task'], ['github', 'A GitHub pull request'], ['manual', 'A pasted diff']] as const).map(([v, label]) => (
              <label key={v} className="flex items-center gap-1.5 text-sm"><input type="radio" name="source" value={v} checked={source === v} onChange={() => setSource(v)} /> {label}</label>
            ))}
          </fieldset>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1 text-sm">Task id{source === 'harness' ? ' (required)' : ' (optional, links ACs & gates)'}
              <input value={taskId} onChange={(e) => setTaskId(e.target.value)} className="font-mono" required={source === 'harness'} maxLength={200} />
            </label>
            {source !== 'harness' ? (
              <label className="flex flex-col gap-1 text-sm">Project id {taskId ? '(from the task)' : '(required without a task)'}
                <input value={projectId} onChange={(e) => setProjectId(e.target.value)} className="font-mono" required={!taskId.trim()} maxLength={200} />
              </label>
            ) : null}
            {source === 'github' ? (
              <>
                <label className="flex flex-col gap-1 text-sm">Repository (owner/name)<input value={repo} onChange={(e) => setRepo(e.target.value)} required pattern="[A-Za-z0-9_.\-]+/[A-Za-z0-9_.\-]+" /></label>
                <label className="flex flex-col gap-1 text-sm">PR number<input value={number} onChange={(e) => setNumber(e.target.value)} required inputMode="numeric" pattern="[0-9]+" /></label>
              </>
            ) : null}
            {source === 'manual' ? <label className="flex flex-col gap-1 text-sm sm:col-span-2">Title<input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={300} /></label> : null}
          </div>
          {source === 'manual' ? (
            <label className="flex flex-col gap-1 text-sm">Unified diff (`git diff` output)
              <textarea value={diff} onChange={(e) => setDiff(e.target.value)} required rows={10} className="font-mono text-xs" spellCheck={false} />
            </label>
          ) : null}
          <p className="muted text-xs">
            {source === 'harness' ? 'Uses the latest code diff recorded for the task.'
              : source === 'github' ? 'Read through the Tool Gateway (GitHub App). The PR text and patches are untrusted data.'
                : 'The diff is parsed on the server; malformed hunks are rejected.'}
          </p>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-ghost" onClick={() => setOpen(false)}>Cancel</button>
            <button className="btn" disabled={pending}>Create change set</button>
          </div>
          <MutationStatus error={harness.error ?? pr.error ?? manual.error} pending={pending} />
        </form>
      ) : null}
    </div>
  );
}
