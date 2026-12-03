'use client';
/**
 * New work item, full screen (Linear-style): a top bar (back, breadcrumb, Cancel, Create), a wide editor on the left
 * (title, description, requirement sources with drag and drop) and the properties in a side panel on the right
 * (planning, then risk and code for stories). Ctrl/⌘+Enter creates.
 */
import { ChevronDown, ChevronLeft, FileText, Paperclip, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useRef, useState, type DragEvent, type FormEvent, type ReactNode } from 'react';
import { prepareAttachment, uploadInput, type PreparedAttachment } from '@/components/backlog/prepare-attachment';
import { MutationStatus } from '@/components/mutation-status';
import { ATTACHMENT_ACCEPT, ATTACHMENTS_PER_CREATE, LEVELS, LEVEL_LABEL, PARENT_LEVELS, PRIORITIES, PRIORITY_LABEL, SOURCE_KINDS, SOURCE_KIND_LABEL, attachmentProblem, defaultSourceKind, formatBytes, type Level, type SourceKind } from '@/lib/backlog';
import { trpc } from '@/lib/trpc/react';
import type { CreateWorkItemInput } from '@/lib/trpc/types';

const KINDS = ['feature', 'bug', 'refactor', 'chore', 'spike', 'incident'] as const;
const TIERS = ['T0', 'T1', 'T2', 'T3', 'T4'] as const;
const AUTONOMY = ['L0', 'L1', 'L2', 'L3', 'L4'] as const;
/** Base64 budget for attachments sent inline with the create call (platform HTTP body limit is 4 MiB). */
const INLINE_BUDGET = 3_000_000;

export function CreateWorkItemForm({ projects, defaultProjectId, defaultLevel, defaultParentId, notice }: {
  projects: { id: string; name: string; floor: string }[]; defaultProjectId?: string | undefined; defaultLevel?: Level | undefined; defaultParentId?: string | undefined;
  /** Shown above the editor (e.g. the user's roles cannot create work items). */
  notice?: ReactNode;
}) {
  const router = useRouter();
  const create = trpc.workItems.create.useMutation();
  const upload = trpc.backlog.attachments.upload.useMutation();
  const start = trpc.workItems.start.useMutation();
  const [projectId, setProjectId] = useState(defaultProjectId && projects.some((p) => p.id === defaultProjectId) ? defaultProjectId : projects[0]!.id);
  const [level, setLevel] = useState<Level>(defaultLevel ?? 'story');
  const [parentId, setParentId] = useState(defaultParentId ?? '');
  const [files, setFiles] = useState<Array<{ file: File; kind: SourceKind }>>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const floor = projects.find((p) => p.id === projectId)?.floor;
  const epics = trpc.workItems.list.useQuery({ projectId, level: 'epic', limit: 200 });
  const features = trpc.workItems.list.useQuery({ projectId, level: 'feature', limit: 200 }, { enabled: level === 'story' });
  const parents = [...(PARENT_LEVELS[level].includes('epic') ? epics.data?.items ?? [] : []), ...(PARENT_LEVELS[level].includes('feature') ? features.data?.items ?? [] : [])]
    .filter((w) => !['done', 'cancelled', 'rejected'].includes(w.status) || w.workItemId === parentId);
  const container = level !== 'story';

  function addFiles(list: FileList | null) {
    const next = [...files, ...[...(list ?? [])].map((file) => ({ file, kind: defaultSourceKind(file.name) }))];
    const problems = next.map((f) => attachmentProblem(f.file)).filter(Boolean);
    if (next.length > ATTACHMENTS_PER_CREATE) problems.push(`at most ${ATTACHMENTS_PER_CREATE} files here (attach more from the work item page)`);
    setFileError(problems.length ? problems.join('; ') : null);
    if (!problems.length) setFiles(next);
  }

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const s = (k: string) => { const v = String(f.get(k) ?? '').trim(); return v || undefined; };
    const paths = (s('touchedPaths') ?? '').split(/\r?\n/).map((p) => p.trim()).filter(Boolean);
    const value = s('valueScore');
    setBusy(true); setWarning(null);
    try {
      const prepared: PreparedAttachment[] = [];
      for (const x of files) prepared.push(await prepareAttachment(x.file, x.kind));
      const warnings = prepared.map((p) => p.warning).filter(Boolean);
      const inline = prepared.reduce((n, p) => n + p.contentBase64.length + (p.extractedText?.length ?? 0), 0) <= INLINE_BUDGET;
      const input: CreateWorkItemInput = {
        projectId, kind: (s('kind') ?? 'feature') as CreateWorkItemInput['kind'], title: s('title') ?? '',
        ...(s('description') ? { description: s('description') } : {}),
        ...(!container && s('riskTier') ? { riskTier: s('riskTier') as CreateWorkItemInput['riskTier'] } : {}),
        ...(!container && s('autonomy') ? { autonomy: s('autonomy') as CreateWorkItemInput['autonomy'] } : {}),
        ...(!container && paths.length ? { touchedPaths: paths } : {}),
        ...(!container && s('repoRef') ? { repoRef: s('repoRef') } : {}),
        ...(!container && s('baseCommit') ? { baseCommit: s('baseCommit') } : {}),
        level, ...(parentId ? { parentWorkItemId: parentId } : {}),
        ...(s('priority') ? { priority: s('priority') as CreateWorkItemInput['priority'] } : {}),
        ...(value !== undefined && Number.isFinite(Number(value)) ? { valueScore: Number(value) } : {}),
        ...(prepared.length && inline ? { attachments: prepared.map(uploadInput) } : {}),
        // large sources: create the story on hold, attach them one by one, then submit it
        ...(prepared.length && !inline ? { start: false } : {}),
      };
      const wi = await create.mutateAsync(input);
      if (prepared.length && !inline) {
        for (const p of prepared) await upload.mutateAsync({ workItemId: wi.workItemId, attachment: uploadInput(p) });
        if (!container) await start.mutateAsync({ id: wi.workItemId });
      }
      if (warnings.length) setWarning(warnings.join('; '));
      router.push(container ? `/backlog/${encodeURIComponent(wi.workItemId)}` : `/work/${encodeURIComponent(wi.workItemId)}`);
    } catch {
      /* shown by MutationStatus */
    } finally { setBusy(false); }
  }

  const hasFiles = (e: DragEvent) => [...e.dataTransfer.types].includes('Files');
  const project = projects.find((p) => p.id === projectId);
  /**
   * Back / Cancel return to where this was opened from: the parent epic / feature (?parent=), the project's backlog
   * when an epic or feature is being created (Backlog page links), otherwise the work items list.
   */
  const backHref = defaultParentId ? `/backlog/${encodeURIComponent(defaultParentId)}`
    : defaultLevel && defaultLevel !== 'story' ? `/backlog${defaultProjectId ? `?projectId=${encodeURIComponent(defaultProjectId)}` : ''}` : '/work';
  const fromBacklog = backHref.startsWith('/backlog');

  return (
    <form ref={formRef} onSubmit={(e) => void submit(e)} aria-label="Create work item"
      onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !busy) { e.preventDefault(); formRef.current?.requestSubmit(); } }}
      className="flex h-full min-h-0 flex-col">
      {/* ── Top bar ── */}
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-line px-3 sm:px-4 dark:border-line-dark">
        <Link href={backHref} className="btn-ghost !size-8 !p-0" aria-label="Back"><ChevronLeft className="size-4" aria-hidden /></Link>
        <nav aria-label="Location" className="flex min-w-0 flex-1 items-center gap-1.5 text-body">
          <Link href={fromBacklog ? backHref : '/work'} className="hidden shrink-0 text-zinc-500 no-underline hover:text-ink hover:no-underline sm:inline dark:text-zinc-400 dark:hover:text-zinc-50">{fromBacklog ? 'Backlog' : 'Work items'}</Link>
          <span className="hidden text-zinc-400 sm:inline" aria-hidden>/</span>
          {project ? <span className="hidden max-w-48 truncate text-zinc-500 md:inline dark:text-zinc-400">{project.name}</span> : null}
          {project ? <span className="hidden text-zinc-400 md:inline" aria-hidden>/</span> : null}
          <h1 className="truncate font-sans text-body font-medium tracking-normal">New {LEVEL_LABEL[level].toLowerCase()}</h1>
        </nav>
        <MutationStatus error={create.error ?? upload.error ?? start.error} pending={busy} success={warning} />
        <Link href={backHref} className="btn-ghost hidden h-8 text-label sm:inline-flex">Cancel</Link>
        <button className="btn h-8 !px-3 text-label" disabled={busy} title="Create (Ctrl+Enter)">
          Create {LEVEL_LABEL[level].toLowerCase()}<span className="kbd ml-1 hidden !border-white/20 !bg-white/10 !text-current md:inline-flex">Ctrl ↵</span>
        </button>
      </header>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
        {/* ── Editor ── */}
        <div className="flex min-w-0 flex-1 flex-col lg:overflow-y-auto"
          onDragOver={(e) => { if (hasFiles(e)) { e.preventDefault(); setDragging(true); } }}
          onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
          onDrop={(e) => { if (!hasFiles(e)) return; e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}>
          <div className="relative mx-auto flex w-full max-w-4xl flex-1 flex-col px-4 py-6 sm:px-8 sm:py-8">
            {dragging ? <div className="pointer-events-none absolute inset-3 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-brand-400 bg-brand-50/90 text-sm font-medium text-brand-800 dark:bg-brand-950/80 dark:text-brand-200">Drop files to attach as requirement sources</div> : null}
            {notice ? <div className="mb-4">{notice}</div> : null}
            <label className="sr-only" htmlFor="wi-title">Title</label>
            <input id="wi-title" name="title" required maxLength={500} autoFocus placeholder={`${LEVEL_LABEL[level]} title`}
              className="!min-h-0 w-full !rounded-none !border-0 !bg-transparent !p-0 font-sans text-[26px] leading-tight font-semibold tracking-tight !shadow-none outline-none placeholder:text-zinc-300 dark:placeholder:text-zinc-600" />
            <label className="sr-only" htmlFor="wi-desc">{container ? 'Goal and description' : 'Description'}</label>
            <textarea id="wi-desc" name="description" maxLength={20000}
              placeholder={container ? 'What is the goal? Which outcome does it deliver, for whom, and how is success measured?' : 'Describe the work: the problem, who it is for, the expected behaviour and acceptance criteria. The agents clarify what is missing.'}
              className="mt-4 min-h-64 w-full flex-1 resize-none !rounded-none !border-0 !bg-transparent !p-0 text-[15px] leading-7 !shadow-none outline-none" />
            <p className="muted mt-2 text-xs">{container ? 'Epics and features are planning containers: they group stories and are not run by the agents. Their status is rolled up from their stories.' : 'Stories run the delivery lifecycle: the agents clarify, specify, plan and build them.'}</p>

            <section aria-labelledby="h-sources" className="mt-6 border-t border-line pt-4 dark:border-line-dark">
              <div className="flex flex-wrap items-center gap-2">
                <h2 id="h-sources" className="text-sm font-medium">Requirement sources</h2>
                <span className="muted flex-1 text-xs">PDF, Word, Markdown, e-mail (.eml), meeting notes; up to 2 MB each.{container ? '' : ' Their text is given to the agents with the description.'}</span>
                <label className="btn-secondary h-8 cursor-pointer text-label"><Paperclip className="size-3.5" aria-hidden />Attach files
                  <input type="file" multiple accept={ATTACHMENT_ACCEPT} className="sr-only" onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
                </label>
              </div>
              {files.length ? (
                <ul className="mt-3 grid gap-2 sm:grid-cols-2">
                  {files.map((x, i) => (
                    <li key={`${x.file.name}-${i}`} className="flex items-center gap-2 rounded-lg border border-line bg-canvas p-2 text-sm dark:border-line-dark dark:bg-canvas-dark">
                      <span className="icon-tile !size-8"><FileText className="size-4" aria-hidden /></span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium" title={x.file.name}>{x.file.name}</span>
                        <span className="muted text-xs">{formatBytes(x.file.size)}</span>
                      </span>
                      <select aria-label={`Source kind of ${x.file.name}`} value={x.kind} className="!min-h-7 h-7 max-w-32 text-xs" onChange={(e) => setFiles(files.map((y, j) => (j === i ? { ...y, kind: e.target.value as SourceKind } : y)))}>
                        {SOURCE_KINDS.map((k) => <option key={k} value={k}>{SOURCE_KIND_LABEL[k]}</option>)}
                      </select>
                      <button type="button" className="grid size-7 place-items-center rounded-md text-zinc-500 hover:bg-hover hover:text-red-600 dark:hover:bg-hover-dark" aria-label={`Remove ${x.file.name}`} onClick={() => setFiles(files.filter((_, j) => j !== i))}><X className="size-3.5" aria-hidden /></button>
                    </li>
                  ))}
                </ul>
              ) : <p className="muted mt-2 text-xs">Or drop files anywhere on the editor.</p>}
              {fileError ? <p className="mt-2 text-sm text-red-700 dark:text-red-400" role="alert">{fileError}</p> : null}
            </section>
          </div>
        </div>

        {/* ── Properties ── */}
        <aside aria-label="Properties" className="shrink-0 border-t border-line bg-page/60 lg:w-80 lg:overflow-y-auto lg:border-t-0 lg:border-l xl:w-96 dark:border-line-dark dark:bg-page-dark/60">
          <div className="grid gap-5 p-4 sm:p-5">
            <Group title="Planning">
              <Field label="Project">
                <select name="projectId" value={projectId} onChange={(e) => { setProjectId(e.target.value); setParentId(''); }} required>
                  {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </Field>
              <Field label="Backlog level">
                <select name="level" value={level} onChange={(e) => { setLevel(e.target.value as Level); setParentId(''); }}>
                  {LEVELS.map((l) => <option key={l} value={l}>{LEVEL_LABEL[l]}</option>)}
                </select>
              </Field>
              <Field label="Kind">
                <select name="kind" defaultValue="feature">{KINDS.map((k) => <option key={k}>{k}</option>)}</select>
              </Field>
              <Field label="Parent">
                <select name="parentWorkItemId" value={parentId} onChange={(e) => setParentId(e.target.value)} disabled={level === 'epic'}>
                  <option value="">{level === 'epic' ? 'None (epics are top level)' : 'None (top level)'}</option>
                  {parents.map((p) => <option key={p.workItemId} value={p.workItemId}>{LEVEL_LABEL[p.level as Level] ?? p.level}: {p.title}</option>)}
                </select>
              </Field>
              <Field label="Priority">
                <select name="priority" defaultValue="">
                  <option value="">Not prioritised</option>
                  {PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
                </select>
              </Field>
              <Field label="Business value" hint="Optional score, 0–1000">
                <input name="valueScore" type="number" min={0} max={1000} step="any" placeholder="—" />
              </Field>
            </Group>

            {!container ? (
              <>
                <Group title="Risk & autonomy">
                  <Field label="Risk tier" hint={`Project floor ${floor ?? '-'}; a tier below the rule-based floor is raised.`}>
                    <select name="riskTier" defaultValue="">
                      <option value="">Auto (rule-based)</option>
                      {TIERS.map((t) => <option key={t}>{t}</option>)}
                    </select>
                  </Field>
                  <Field label="Autonomy" hint="Capped by the tier's maximum autonomy.">
                    <select name="autonomy" defaultValue="">
                      <option value="">Default for tier</option>
                      {AUTONOMY.map((a) => <option key={a}>{a}</option>)}
                    </select>
                  </Field>
                </Group>
                <details className="group/code">
                  <summary className="flex cursor-pointer list-none items-center gap-1 text-caption font-medium text-zinc-500 hover:text-ink dark:text-zinc-400 dark:hover:text-zinc-50">
                    Code context<ChevronDown className="size-3.5 transition-transform group-open/code:rotate-180" aria-hidden />
                  </summary>
                  <div className="mt-3 grid gap-3">
                    <Field label="Touched paths" hint="One per line. Sets the risk tier (auth, payment, migrations, secrets…).">
                      <textarea name="touchedPaths" rows={3} className="font-mono text-xs" />
                    </Field>
                    <Field label="Repository ref"><input name="repoRef" /></Field>
                    <Field label="Base commit"><input name="baseCommit" className="font-mono" /></Field>
                  </div>
                </details>
              </>
            ) : null}
          </div>
        </aside>
      </div>
    </form>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="grid gap-3">
      <legend className="mb-2 text-caption font-medium text-zinc-500 dark:text-zinc-400">{title}</legend>
      {children}
    </fieldset>
  );
}

/** Label on the left, control on the right (stacks on narrow panels). */
function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="grid gap-1 text-body sm:grid-cols-[7.5rem_minmax(0,1fr)] sm:items-center sm:gap-x-3 lg:grid-cols-1 xl:grid-cols-[7.5rem_minmax(0,1fr)]">
      <span className="text-zinc-600 dark:text-zinc-300">{label}</span>
      <span className="grid min-w-0 gap-1 [&>input]:w-full [&>select]:w-full [&>textarea]:w-full">
        {children}
        {hint ? <span className="muted text-xs">{hint}</span> : null}
      </span>
    </label>
  );
}
