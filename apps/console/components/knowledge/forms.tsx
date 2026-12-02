'use client';
/**
 * Knowledge client forms: create item, new version (JSON content editor), approve / retire, document upload, access
 * matrix editor and learning actions. Controls are hidden for roles that cannot use them; the platform (and the AI
 * service for learning) enforce RBAC on every call.
 */
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { DOMAINS, ITEM_TYPES, KBS, TENANT_WIDE_KBS, humanize, parseContent, type Domain, type ItemType, type Kb } from '@/lib/knowledge';
import { trpc } from '@/lib/trpc/react';

const errCls = 'text-sm text-red-700 dark:text-red-300';

export function CreateItemForm({ projects, canTenantWide, defaultProjectId }: { projects: Array<{ projectId: string; name: string }>; canTenantWide: boolean; defaultProjectId?: string }) {
  const router = useRouter();
  const kbs = KBS.filter((k) => canTenantWide || !TENANT_WIDE_KBS.includes(k));
  const [f, setF] = useState({ kb: 'project' as Kb, projectId: defaultProjectId ?? projects[0]?.projectId ?? '', itemType: 'business_rule' as ItemType, sdlcDomain: '' as '' | Domain, itemKey: '', title: '', content: '{\n  \n}', changeNote: '', status: 'draft' as 'draft' | 'proposed' });
  const [parseError, setParseError] = useState<string | null>(null);
  const create = trpc.knowledge.items.create.useMutation({ onSuccess: (it) => router.push(`/knowledge/items/${encodeURIComponent(it.itemId)}`) });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((c) => ({ ...c, [k]: v }));
  function submit(e: FormEvent) {
    e.preventDefault();
    const c = parseContent(f.content);
    if (!c.ok) { setParseError(c.error); return; }
    setParseError(null);
    create.mutate({
      kb: f.kb, ...(f.kb === 'organization' ? {} : { projectId: f.projectId }), itemType: f.itemType, ...(f.sdlcDomain ? { sdlcDomain: f.sdlcDomain } : {}),
      itemKey: f.itemKey.trim(), title: f.title.trim(), content: c.value, changeNote: f.changeNote, status: f.status,
    });
  }
  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2" aria-label="Create knowledge item">
      <label className="flex flex-col gap-1">Knowledge base
        <select value={f.kb} onChange={(e) => set('kb', e.target.value as Kb)}>{kbs.map((k) => <option key={k} value={k}>{humanize(k)}</option>)}</select>
      </label>
      {f.kb !== 'organization' ? (
        <label className="flex flex-col gap-1">Project
          <select value={f.projectId} onChange={(e) => set('projectId', e.target.value)} required>{projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}</select>
        </label>
      ) : <div />}
      <label className="flex flex-col gap-1">Type
        <select value={f.itemType} onChange={(e) => set('itemType', e.target.value as ItemType)}>{ITEM_TYPES.map((t) => <option key={t} value={t}>{humanize(t)}</option>)}</select>
      </label>
      <label className="flex flex-col gap-1">SDLC domain
        <select value={f.sdlcDomain} onChange={(e) => set('sdlcDomain', e.target.value as Domain | '')}>
          <option value="">Default for the type</option>{DOMAINS.map((d) => <option key={d} value={d}>{humanize(d)}</option>)}
        </select>
      </label>
      <label className="flex flex-col gap-1">Key <input value={f.itemKey} onChange={(e) => set('itemKey', e.target.value)} required maxLength={120} placeholder="e.g. BR-001" /></label>
      <label className="flex flex-col gap-1">Title <input value={f.title} onChange={(e) => set('title', e.target.value)} required maxLength={300} /></label>
      <label className="flex flex-col gap-1 sm:col-span-2">Content (JSON object)
        <textarea value={f.content} onChange={(e) => set('content', e.target.value)} rows={10} spellCheck={false} className="font-mono text-xs" aria-invalid={!!parseError} />
      </label>
      <label className="flex flex-col gap-1">Change note <input value={f.changeNote} onChange={(e) => set('changeNote', e.target.value)} maxLength={2000} /></label>
      <label className="flex flex-col gap-1">Status
        <select value={f.status} onChange={(e) => set('status', e.target.value as 'draft' | 'proposed')}><option value="draft">Draft</option><option value="proposed">Proposed (ready for approval)</option></select>
      </label>
      {parseError ? <p role="alert" className={`${errCls} sm:col-span-2`}>{parseError}</p> : null}
      <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
        <button className="btn" disabled={create.isPending || (f.kb !== 'organization' && !f.projectId)}>Create item</button>
        <MutationStatus error={create.error} pending={create.isPending} />
      </div>
    </form>
  );
}

export function NewVersionForm({ itemId, currentVersion, title, content }: { itemId: string; currentVersion: number; title: string; content: unknown }) {
  const router = useRouter();
  const initial = JSON.stringify(content ?? {}, null, 2);
  const [text, setText] = useState(initial);
  const [t, setT] = useState(title);
  const [note, setNote] = useState('');
  const [status, setStatus] = useState<'draft' | 'proposed'>('proposed');
  const [parseError, setParseError] = useState<string | null>(null);
  const add = trpc.knowledge.items.addVersion.useMutation({ onSuccess: () => { setNote(''); router.refresh(); } });
  function submit(e: FormEvent) {
    e.preventDefault();
    const c = parseContent(text);
    if (!c.ok) { setParseError(c.error); return; }
    setParseError(null);
    add.mutate({ id: itemId, version: { content: c.value, changeNote: note, expectedVersion: currentVersion, status, ...(t.trim() && t.trim() !== title ? { title: t.trim() } : {}) } });
  }
  return (
    <form onSubmit={submit} className="space-y-3" aria-label="New version">
      <label className="flex flex-col gap-1">Title <input value={t} onChange={(e) => setT(e.target.value)} maxLength={300} /></label>
      <label className="flex flex-col gap-1">Content (JSON object)
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={14} spellCheck={false} className="font-mono text-xs" aria-invalid={!!parseError} />
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1">Change note <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} required /></label>
        <label className="flex flex-col gap-1">Status
          <select value={status} onChange={(e) => setStatus(e.target.value as 'draft' | 'proposed')}><option value="proposed">Proposed (ready for approval)</option><option value="draft">Draft</option></select>
        </label>
      </div>
      {parseError ? <p role="alert" className={errCls}>{parseError}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn" disabled={add.isPending}>Save as v{currentVersion + 1}</button>
        <MutationStatus error={add.error} pending={add.isPending} success={add.data ? `Saved v${add.data.version.version}` : null} />
      </div>
    </form>
  );
}

export function ItemActions({ itemId, currentVersion, approvedVersion, status, canApprove, canRetire }: {
  itemId: string; currentVersion: number; approvedVersion: number | null; status: string; canApprove: boolean; canRetire: boolean;
}) {
  const router = useRouter();
  const [reason, setReason] = useState('');
  const approve = trpc.knowledge.items.approve.useMutation({ onSuccess: () => router.refresh() });
  const retire = trpc.knowledge.items.retire.useMutation({ onSuccess: () => router.refresh() });
  if (status === 'retired') return <p className="muted text-sm">Retired. No further versions or approvals.</p>;
  const approvable = canApprove && !(status === 'approved' && approvedVersion === currentVersion);
  return (
    <div className="space-y-3">
      {approvable ? (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn" disabled={approve.isPending} onClick={() => approve.mutate({ id: itemId, version: currentVersion })}>Approve v{currentVersion}</button>
          <MutationStatus error={approve.error} pending={approve.isPending} success={approve.data ? `Approved v${approve.data.approvedVersion}` : null} />
        </div>
      ) : null}
      {canRetire ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); retire.mutate({ id: itemId, reason }); }} aria-label="Retire item">
          <label className="flex flex-col gap-1 text-sm">Retire reason <input value={reason} onChange={(e) => setReason(e.target.value)} required maxLength={2000} /></label>
          <button className="btn-secondary" disabled={retire.isPending || !reason.trim()}>Retire</button>
          <MutationStatus error={retire.error} pending={retire.isPending} />
        </form>
      ) : null}
      {!approvable && !canRetire ? <p className="muted text-sm">Approving needs a person with the lead, approver or admin role.</p> : null}
    </div>
  );
}

const MAX_UPLOAD = Math.floor(2.5 * 1024 * 1024);
const ACCEPT = '.pdf,.docx,.md,.markdown,.txt,.html,.htm,.json,.csv';
function contentTypeOf(file: File): string {
  if (file.type) return file.type;
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  return ({ md: 'text/markdown', markdown: 'text/markdown', txt: 'text/plain', csv: 'text/csv', json: 'application/json', html: 'text/html', htm: 'text/html', pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' } as Record<string, string>)[ext] ?? 'application/octet-stream';
}
async function toBase64(file: File): Promise<string> {
  const buf = new Uint8Array(await file.arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

export function UploadForm({ projects, canTenantWide }: { projects: Array<{ projectId: string; name: string }>; canTenantWide: boolean }) {
  const router = useRouter();
  const kbs = KBS.filter((k) => canTenantWide || !TENANT_WIDE_KBS.includes(k));
  const [kb, setKb] = useState<Kb>('project');
  const [projectId, setProjectId] = useState(projects[0]?.projectId ?? '');
  const [domain, setDomain] = useState<Domain>('requirement');
  const [title, setTitle] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const upload = trpc.knowledge.sources.upload.useMutation({ onSuccess: () => router.refresh() });
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!file) { setLocalError('choose a file'); return; }
    if (file.size > MAX_UPLOAD) { setLocalError(`the file is ${file.size} bytes; the limit is ${MAX_UPLOAD}`); return; }
    setLocalError(null);
    upload.mutate({ title: title.trim() || file.name, kb, sdlcDomain: domain, ...(kb === 'organization' ? {} : { projectId }), contentType: contentTypeOf(file), contentBase64: await toBase64(file) });
  }
  const r = upload.data;
  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2" aria-label="Upload document">
      <label className="flex flex-col gap-1">File <input type="file" accept={ACCEPT} onChange={(e) => setFile(e.target.files?.[0] ?? null)} required /></label>
      <label className="flex flex-col gap-1">Title <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} placeholder="Defaults to the file name" /></label>
      <label className="flex flex-col gap-1">Knowledge base <select value={kb} onChange={(e) => setKb(e.target.value as Kb)}>{kbs.map((k) => <option key={k} value={k}>{humanize(k)}</option>)}</select></label>
      {kb !== 'organization' ? (
        <label className="flex flex-col gap-1">Project <select value={projectId} onChange={(e) => setProjectId(e.target.value)} required>{projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}</select></label>
      ) : <div />}
      <label className="flex flex-col gap-1">SDLC domain <select value={domain} onChange={(e) => setDomain(e.target.value as Domain)}>{DOMAINS.map((d) => <option key={d} value={d}>{humanize(d)}</option>)}</select></label>
      <p className="muted self-end text-xs">PDF, DOCX, Markdown, text, HTML, JSON or CSV, up to 2.5 MB. The AI service extracts, chunks and indexes it.</p>
      {localError ? <p role="alert" className={`${errCls} sm:col-span-2`}>{localError}</p> : null}
      <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
        <button className="btn" disabled={upload.isPending || (kb !== 'organization' && !projectId)}>Upload</button>
        <MutationStatus error={upload.error} pending={upload.isPending}
          success={r ? (r.ingested ? `Indexed: ${r.source.chunkCount} chunks (${r.source.extractor ?? 'extractor'})` : null) : null} />
        {r && !r.ingested ? <p role="alert" className={errCls}>Stored, but ingestion failed: {r.source.error ?? 'unknown error'}</p> : null}
      </div>
    </form>
  );
}

/** Role × domain editor for one role (admin). Saving replaces the platform default for that role in this tenant. */
export function AccessRoleEditor({ role, cells }: { role: string; cells: Record<string, 'read' | 'write' | null> }) {
  const router = useRouter();
  const [state, setState] = useState(cells);
  const set = trpc.knowledge.accessMatrix.set.useMutation({ onSuccess: () => router.refresh() });
  const entries = Object.entries(state).filter((e): e is [Domain, 'read' | 'write'] => e[1] === 'read' || e[1] === 'write').map(([domainId, access]) => ({ domainId, access }));
  return (
    <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); set.mutate({ role, entries }); }} aria-label={`Access of role ${role}`}>
      <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-4">
        {DOMAINS.map((d) => (
          <label key={d} className="flex items-center justify-between gap-2 rounded-lg border border-line px-3 py-2 text-sm dark:border-line-dark">
            <span>{humanize(d)}</span>
            <select value={state[d] ?? ''} onChange={(e) => setState((s) => ({ ...s, [d]: (e.target.value || null) as 'read' | 'write' | null }))} aria-label={`${role} ${d}`}>
              <option value="">None</option><option value="read">Read</option><option value="write">Write</option>
            </select>
          </label>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn" disabled={set.isPending}>Save {role}</button>
        <button type="button" className="btn-secondary" disabled={set.isPending} onClick={() => set.mutate({ role, entries: [] })}>Reset to platform default</button>
        <MutationStatus error={set.error} pending={set.isPending} success={set.data ? `Saved ${set.data.rows.length} grants` : null} />
      </div>
      {entries.length === 0 ? <p className="muted text-xs">With no grants the role falls back to the platform default (a tenant cannot store an empty set).</p> : null}
    </form>
  );
}

type Msg = { ok: boolean; text: string } | null;
export function LearningActions({ memoryId, scope }: { memoryId: string; scope: string | undefined }) {
  const router = useRouter();
  // promotion only widens the scope: project → tenant → global_msn
  const targets = scope === 'global_msn' ? [] : scope === 'tenant' ? ['global_msn'] : ['tenant', 'global_msn'];
  const [target, setTarget] = useState(targets[0] ?? '');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  async function send(body: Record<string, unknown>, ok: string) {
    setBusy(true); setMsg(null);
    try {
      const res = await fetch('/api/knowledge/learning', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ memoryId, reason, ...body }) });
      const json = (await res.json().catch(() => ({}))) as { error?: unknown };
      setMsg(res.ok ? { ok: true, text: ok } : { ok: false, text: typeof json.error === 'string' ? json.error : `HTTP ${res.status}` });
      if (res.ok) router.refresh();
    } finally { setBusy(false); }
  }
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className="flex flex-col gap-1 text-xs">Reason <input value={reason} onChange={(e) => setReason(e.target.value)} minLength={3} maxLength={1000} className="w-56" /></label>
      <label className="flex flex-col gap-1 text-xs">Scope
        <select value={target} onChange={(e) => setTarget(e.target.value)} disabled={!targets.length}>{targets.map((s) => <option key={s} value={s}>{s}</option>)}</select>
      </label>
      <button type="button" className="btn-secondary" disabled={busy || !target || reason.trim().length < 3} onClick={() => send({ op: 'promote-scope', scope: target }, `Promoted to ${target}`)}>Promote scope</button>
      <button type="button" className="btn-secondary" disabled={busy || reason.trim().length < 3} onClick={() => send({ op: 'to-loop-c' }, 'Sent to Loop C')}>Send to Loop C</button>
      {msg ? <p aria-live="polite" role={msg.ok ? undefined : 'alert'} className={`text-xs ${msg.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}`}>{msg.text}</p> : null}
    </div>
  );
}
