'use client';
/**
 * Requester entry: a whole product request in plain language (any language) + documents + autonomy mode + optional
 * budget, started as a project run (`projectRuns.start`). On success the browser goes to the run page.
 */
import { Paperclip, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, type ChangeEvent, type FormEvent } from 'react';
import { prepareAttachment, uploadInput, type PreparedAttachment } from '@/components/backlog/prepare-attachment';
import { MutationStatus } from '@/components/mutation-status';
import { ATTACHMENT_ACCEPT, attachmentProblem, formatBytes } from '@/lib/backlog';
import {
  AUTONOMY_MODES, MODE_LABEL, MODE_SUMMARY, REQUEST_MAX, RUN_ATTACHMENTS_MAX, parseBudget, requestProblem, runHref, suggestTitle, type AutonomyMode, type BudgetFields,
} from '@/lib/project-run';
import { trpc } from '@/lib/trpc/react';

interface Attached { prepared: PreparedAttachment; size: number }

const EXAMPLE = 'Tôi muốn xây dựng một hệ thống CRM quản lý khách hàng, nhân viên kinh doanh, cơ hội bán hàng và báo cáo doanh thu';

export function RequestForm({ projects, initialProjectId, defaultMode = 'supervised' }: {
  projects: { projectId: string; name: string; canStart: boolean }[]; initialProjectId?: string | undefined; defaultMode?: AutonomyMode;
}) {
  const router = useRouter();
  const startable = projects.filter((p) => p.canStart);
  const [projectId, setProjectId] = useState(() => (initialProjectId && startable.some((p) => p.projectId === initialProjectId) ? initialProjectId : startable[0]?.projectId ?? ''));
  const [request, setRequest] = useState('');
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<AutonomyMode>(defaultMode);
  const [files, setFiles] = useState<Attached[]>([]);
  const [busy, setBusy] = useState(false);
  const [budget, setBudget] = useState<BudgetFields>({ includeShould: true });
  const [problems, setProblems] = useState<string[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const start = trpc.projectRuns.start.useMutation({ onSuccess: (v) => router.push(runHref(v.run.projectId, v.run.runId)) });

  async function onFiles(e: ChangeEvent<HTMLInputElement>) {
    const picked = [...(e.target.files ?? [])];
    e.target.value = '';
    if (!picked.length) return;
    const room = RUN_ATTACHMENTS_MAX - files.length;
    const errs = picked.map(attachmentProblem).filter((p): p is string => !!p);
    if (picked.length > room) errs.push(`At most ${RUN_ATTACHMENTS_MAX} documents per request.`);
    if (errs.length) { setProblems(errs); return; }
    setProblems([]); setBusy(true);
    try {
      const out: Attached[] = [];
      for (const f of picked) out.push({ prepared: await prepareAttachment(f), size: f.size });
      setFiles((prev) => [...prev, ...out]);
      const warn = out.map((a) => a.prepared.warning).filter((w): w is string => !!w);
      setNotes(warn);
    } finally { setBusy(false); }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const errs: string[] = [];
    if (!projectId) errs.push('Choose a project.');
    const rp = requestProblem(request);
    if (rp) errs.push(rp);
    const b = parseBudget(budget);
    errs.push(...b.errors);
    setProblems(errs);
    if (errs.length) return;
    start.mutate({
      projectId,
      input: {
        request: request.trim(), mode,
        ...(title.trim() ? { title: title.trim().slice(0, 200) } : {}),
        ...(files.length ? { attachments: files.map((f) => uploadInput(f.prepared)) } : {}),
        ...(b.budget ? { budget: b.budget } : {}),
      },
    });
  }

  if (!startable.length) return null;
  const set = (k: keyof BudgetFields) => (e: ChangeEvent<HTMLInputElement>) => setBudget((b) => ({ ...b, [k]: k === 'includeShould' ? e.target.checked : e.target.value }));

  return (
    <form onSubmit={submit} className="space-y-8" aria-label="Start a project run" noValidate>
      <div className="grid gap-4 sm:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]">
        <label className="flex flex-col gap-1 text-sm font-medium">Project
          <select value={projectId} onChange={(e) => setProjectId(e.target.value)} required>
            {startable.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium">Name of the product (optional)
          <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} placeholder={request.trim() ? suggestTitle(request) : 'e.g. Sales CRM'} />
        </label>
      </div>

      <div>
        <label htmlFor="request" className="mb-1 block text-sm font-medium">What do you want to build?</label>
        <p id="request-hint" className="muted mb-2 text-sm">Write it the way you would explain it to a colleague, in any language: who will use it, what they need to do, and what matters most. You do not need technical terms.</p>
        <textarea
          id="request" aria-describedby="request-hint" value={request} onChange={(e) => setRequest(e.target.value)} rows={9} maxLength={REQUEST_MAX} required
          placeholder={EXAMPLE} className="w-full text-[15px] leading-6"
        />
        <div className="muted mt-1 flex flex-wrap justify-between gap-2 text-xs">
          {!request ? <button type="button" className="underline underline-offset-2" onClick={() => setRequest(EXAMPLE)}>Use the example</button> : <span />}
          <span className="tabular-nums">{request.length.toLocaleString('en-US')} / {REQUEST_MAX.toLocaleString('en-US')}</span>
        </div>
      </div>

      <fieldset>
        <legend className="mb-1 text-sm font-medium">Documents (optional)</legend>
        <p className="muted mb-2 text-sm">Briefs, requirement documents, e-mails or meeting notes. Text is read from PDF and Word files. Up to {RUN_ATTACHMENTS_MAX} files, 2 MB each.</p>
        {files.length ? (
          <ul className="panel mb-3 divide-y divide-line text-sm dark:divide-line-dark">
            {files.map((f, i) => (
              <li key={`${f.prepared.filename}-${i}`} className="flex items-center justify-between gap-3 px-4 py-2">
                <span className="min-w-0 truncate"><Paperclip className="mr-1.5 inline size-3.5 text-zinc-400" aria-hidden />{f.prepared.filename}
                  <span className="muted ml-2 text-xs">{formatBytes(f.size)}{f.prepared.extractedText ? `, ${f.prepared.extractedText.length.toLocaleString('en-US')} characters of text` : ''}{f.prepared.warning ? ', no text extracted' : ''}</span>
                </span>
                <button type="button" className="rounded p-1 hover:bg-zinc-100 dark:hover:bg-hover-dark" aria-label={`Remove ${f.prepared.filename}`} onClick={() => setFiles((prev) => prev.filter((_, j) => j !== i))}>
                  <X className="size-4" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {files.length < RUN_ATTACHMENTS_MAX ? (
          <label className="btn-secondary cursor-pointer">
            {busy ? 'Reading files…' : 'Attach documents'}
            <input type="file" multiple accept={ATTACHMENT_ACCEPT} className="sr-only" disabled={busy} onChange={(e) => void onFiles(e)} />
          </label>
        ) : null}
        {notes.length ? <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">{notes.join('; ')}</p> : null}
      </fieldset>

      <fieldset>
        <legend className="mb-2 text-sm font-medium">How much should the AI decide on its own?</legend>
        <div className="grid gap-3 md:grid-cols-2">
          {AUTONOMY_MODES.map((m) => (
            <label key={m} className={`panel flex cursor-pointer gap-3 p-4 ${mode === m ? 'ring-2 ring-brand-500' : ''}`}>
              <input type="radio" name="mode" value={m} checked={mode === m} onChange={() => setMode(m)} className="mt-1" />
              <span>
                <span className="block font-medium">{MODE_LABEL[m]}{m === 'supervised' ? <span className="muted ml-2 text-xs font-normal">default</span> : null}</span>
                <span className="muted mt-1 block text-sm leading-6">{MODE_SUMMARY[m]}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <details className="group">
        <summary className="cursor-pointer text-sm font-medium">Budget, deadline and pace (optional)</summary>
        <p className="muted mt-2 text-sm">The run stops and asks you before it goes over any limit you set here. Leave blank for the platform defaults.</p>
        <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <label className="flex flex-col gap-1 text-sm">Spending limit (USD)<input inputMode="decimal" value={budget.maxUsd ?? ''} onChange={set('maxUsd')} placeholder="e.g. 200" /></label>
          <label className="flex flex-col gap-1 text-sm">Token limit<input inputMode="numeric" value={budget.maxTokens ?? ''} onChange={set('maxTokens')} placeholder="e.g. 20000000" /></label>
          <label className="flex flex-col gap-1 text-sm">Deadline (hours from now)<input inputMode="decimal" value={budget.deadlineHours ?? ''} onChange={set('deadlineHours')} placeholder="e.g. 72" /></label>
          <label className="flex flex-col gap-1 text-sm">Stories built in parallel<input inputMode="numeric" value={budget.wipLimit ?? ''} onChange={set('wipLimit')} placeholder="1–20" /></label>
          <label className="flex flex-col gap-1 text-sm">Automatic rework rounds per story<input inputMode="numeric" value={budget.maxReworkPerStory ?? ''} onChange={set('maxReworkPerStory')} placeholder="0–10" /></label>
          <label className="flex items-center gap-2 self-end text-sm"><input type="checkbox" checked={budget.includeShould !== false} onChange={set('includeShould')} />Also build nice-to-have features when time and budget allow</label>
        </div>
      </details>

      <div className="flex flex-wrap items-center gap-3 border-t border-line pt-5 dark:border-line-dark">
        <button className="btn" disabled={start.isPending || busy}>{start.isPending ? 'Starting…' : 'Start the project'}</button>
        <MutationStatus error={start.error} pending={start.isPending} />
        {problems.length ? <ul role="alert" className="text-sm text-red-700 dark:text-red-400">{problems.map((p) => <li key={p}>{p}</li>)}</ul> : null}
      </div>
    </form>
  );
}
