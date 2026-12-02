'use client';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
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

export function CreateWorkItemForm({ projects, defaultProjectId, defaultLevel, defaultParentId }: {
  projects: { id: string; name: string; floor: string }[]; defaultProjectId?: string | undefined; defaultLevel?: Level | undefined; defaultParentId?: string | undefined;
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

  return (
    <form onSubmit={(e) => void submit(e)} className="card grid max-w-3xl gap-4" aria-label="Create work item">
      <div className="grid gap-4 sm:grid-cols-3">
        <label className="flex flex-col gap-1">Project
          <select name="projectId" value={projectId} onChange={(e) => { setProjectId(e.target.value); setParentId(''); }} required>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">Backlog level
          <select name="level" value={level} onChange={(e) => { setLevel(e.target.value as Level); setParentId(''); }} aria-describedby="level-help">
            {LEVELS.map((l) => <option key={l} value={l}>{LEVEL_LABEL[l]}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">Kind
          <select name="kind" defaultValue="feature">{KINDS.map((k) => <option key={k}>{k}</option>)}</select>
        </label>
      </div>
      <p id="level-help" className="muted -mt-2 text-xs">
        {container ? 'Epics and features are planning containers: they group stories and are not run by the agents. Their status is rolled up from their stories.' : 'Stories run the delivery lifecycle: the agents clarify, specify, plan and build them.'}
      </p>
      <div className="grid gap-4 sm:grid-cols-3">
        <label className="flex flex-col gap-1 sm:col-span-1">Parent
          <select name="parentWorkItemId" value={parentId} onChange={(e) => setParentId(e.target.value)} disabled={level === 'epic'}>
            <option value="">{level === 'epic' ? 'None (epics are top level)' : 'None (top level)'}</option>
            {parents.map((p) => <option key={p.workItemId} value={p.workItemId}>{LEVEL_LABEL[p.level as Level] ?? p.level}: {p.title}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">Priority (MoSCoW)
          <select name="priority" defaultValue="">
            <option value="">Not prioritised</option>
            {PRIORITIES.map((p) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">Business value <span className="muted text-xs">optional score, 0–1000</span>
          <input name="valueScore" type="number" min={0} max={1000} step="any" />
        </label>
      </div>
      <label className="flex flex-col gap-1">Title <input name="title" required maxLength={500} /></label>
      <label className="flex flex-col gap-1">{container ? 'Goal and description' : 'Description'} <textarea name="description" rows={6} maxLength={20000} /></label>

      <fieldset className="grid gap-2">
        <legend className="mb-1">Requirement sources <span className="muted text-xs">documents, PDF, Word, Markdown, e-mail (.eml), meeting notes; up to 2 MB each. {container ? '' : 'Their text is given to the agents with the description.'}</span></legend>
        {files.length ? (
          <ul className="grid gap-1 text-sm">
            {files.map((x, i) => (
              <li key={`${x.file.name}-${i}`} className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{x.file.name}</span><span className="muted text-xs">{formatBytes(x.file.size)}</span>
                <select aria-label={`Source kind of ${x.file.name}`} value={x.kind} onChange={(e) => setFiles(files.map((y, j) => (j === i ? { ...y, kind: e.target.value as SourceKind } : y)))}>
                  {SOURCE_KINDS.map((k) => <option key={k} value={k}>{SOURCE_KIND_LABEL[k]}</option>)}
                </select>
                <button type="button" className="underline underline-offset-2 text-xs" onClick={() => setFiles(files.filter((_, j) => j !== i))}>Remove</button>
              </li>
            ))}
          </ul>
        ) : null}
        <label className="btn-secondary w-fit cursor-pointer">Attach files
          <input type="file" multiple accept={ATTACHMENT_ACCEPT} className="sr-only" onChange={(e) => { addFiles(e.target.files); e.target.value = ''; }} />
        </label>
        {fileError ? <p className="text-sm text-red-700 dark:text-red-400" role="alert">{fileError}</p> : null}
      </fieldset>

      {!container ? (
        <>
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
        </>
      ) : null}
      <div className="flex items-center gap-3">
        <button className="btn" disabled={busy}>Create {LEVEL_LABEL[level].toLowerCase()}</button>
        <MutationStatus error={create.error ?? upload.error ?? start.error} pending={busy} success={warning} />
      </div>
    </form>
  );
}
