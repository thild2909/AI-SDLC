'use client';
/**
 * /architecture workspace: project picker → documents (list + viewer) or ADRs; "Generate from repo" and "Draft from
 * work item" run the Architect Agent through the platform. Selection is mirrored into the URL (shareable links).
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Empty, ErrorPanel, Notice, Skeleton } from '@/components/ui';
import { describeError } from '@/lib/errors';
import { formatDateTime, formatRelative } from '@/lib/format';
import { trpc } from '@/lib/trpc/react';
import { AdrPanel } from './adr-panel';
import { DocumentView } from './document-view';
import type { Roles } from './types';

type Tab = 'documents' | 'adrs';
export interface WorkspaceInit { projectId: string | null; documentId: string | null; adrId: string | null; tab: Tab; workItemId: string | null }
const TIERS = ['T0', 'T1', 'T2', 'T3', 'T4'] as const;
/** Inline action panel (generate / draft / new): a ruled block, not another card. */
const PANEL = 'border-l-[3px] border-ink pl-5 dark:border-white';
const REPO_KINDS = [['erd', 'ERD (SQL migrations)'], ['api', 'API (proto)'], ['c4_container', 'Containers (services + gRPC clients)']] as const;
const DRAFT_KINDS = [['c4_context', 'C4 context'], ['c4_container', 'C4 container'], ['c4_component', 'C4 component'], ['sequence', 'Sequence'], ['dataflow', 'Data flow'], ['deployment', 'Deployment']] as const;

export function ArchitectureWorkspace({ projects, init, roles }: { projects: Array<{ projectId: string; name: string }>; init: WorkspaceInit; roles: Roles }) {
  const [projectId, setProjectId] = useState<string | null>(init.projectId ?? projects[0]?.projectId ?? null);
  const [tab, setTab] = useState<Tab>(init.tab);
  const [documentId, setDocumentId] = useState<string | null>(init.documentId);
  const [adrId, setAdrId] = useState<string | null>(init.adrId);
  const [panel, setPanel] = useState<null | 'new' | 'generate' | 'draft'>(init.workItemId && roles.canWrite ? 'draft' : null);

  useEffect(() => {
    const p = new URLSearchParams();
    if (projectId) p.set('project', projectId);
    if (tab === 'adrs') p.set('tab', 'adrs');
    if (tab === 'documents' && documentId) p.set('doc', documentId);
    if (tab === 'adrs' && adrId) p.set('adr', adrId);
    if (init.workItemId) p.set('wi', init.workItemId);
    const next = `${window.location.pathname}?${p.toString()}`;
    if (next !== `${window.location.pathname}${window.location.search}`) window.history.replaceState(null, '', next);
  }, [projectId, tab, documentId, adrId, init.workItemId]);

  const docs = trpc.architecture.documents.list.useQuery({ projectId: projectId ?? '' }, { enabled: !!projectId });
  useEffect(() => { if (tab === 'documents' && !documentId && docs.data?.items[0]) setDocumentId(docs.data.items[0].documentId); }, [docs.data, documentId, tab]);
  const changeProject = useCallback((p: string) => { setProjectId(p); setDocumentId(null); setAdrId(null); setPanel(null); }, []);

  if (!projects.length) return <Empty>No projects yet. Create one under <a href="/projects">Projects</a> to start documenting its architecture.</Empty>;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <label className="flex items-center gap-2 text-sm"><span className="muted">Project</span>
          <select value={projectId ?? ''} onChange={(e) => changeProject(e.target.value)} className="min-w-48">{projects.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}</select>
        </label>
        {roles.canWrite ? (
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-ghost" onClick={() => setPanel(panel === 'new' ? null : 'new')} aria-expanded={panel === 'new'}>New document</button>
            <button type="button" className="btn-secondary" onClick={() => setPanel(panel === 'draft' ? null : 'draft')} aria-expanded={panel === 'draft'}>Draft from a work item</button>
            <button type="button" className="btn" onClick={() => setPanel(panel === 'generate' ? null : 'generate')} aria-expanded={panel === 'generate'}>Generate from repository</button>
          </div>
        ) : <p className="muted text-sm">You can read but not edit architecture (member role or higher edits).</p>}
      </div>

      {projectId && panel === 'generate' ? <GenerateForm projectId={projectId} documentId={tab === 'documents' ? documentId : null} onDone={(id) => { setTab('documents'); setDocumentId(id); setPanel(null); }} /> : null}
      {projectId && panel === 'draft' ? <DraftForm workItemId={init.workItemId} documentId={tab === 'documents' ? documentId : null} onDone={(id) => { setTab('documents'); if (id) setDocumentId(id); setPanel(null); }} /> : null}
      {projectId && panel === 'new' ? <NewDocumentForm projectId={projectId} onDone={(id) => { setTab('documents'); setDocumentId(id); setPanel(null); }} /> : null}

      <div role="tablist" aria-label="Architecture sections" className="flex gap-1 border-b border-line dark:border-line-dark">
        {(['documents', 'adrs'] as const).map((t) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className="tab">
            {t === 'documents' ? 'Diagrams' : 'Decisions'}
            {t === 'documents' && docs.data ? <span className="text-xs text-zinc-400 tabular-nums dark:text-zinc-500">{docs.data.items.length}</span> : null}
          </button>
        ))}
      </div>

      {projectId && tab === 'documents' ? (
        <div className="grid gap-6 lg:grid-cols-[17rem_minmax(0,1fr)] lg:gap-8">
          <nav aria-label="Architecture documents" className="space-y-1">
            {docs.isLoading ? <Skeleton lines={4} /> : docs.error ? <ErrorPanel error={describeError(docs.error)} context="architecture.documents.list" /> : !docs.data?.items.length ? <Empty>No architecture documents in this project yet.{roles.canWrite ? ' Generate one from the repository or create one.' : ''}</Empty> : (
              <ul className="space-y-0.5">
                {docs.data.items.map((d) => {
                  const on = documentId === d.documentId;
                  return (
                    <li key={d.documentId}>
                      <button type="button" onClick={() => setDocumentId(d.documentId)} aria-current={on}
                        className={`w-full rounded-lg px-3 py-2.5 text-left text-sm transition-colors ${on ? 'bg-hover dark:bg-hover-dark' : 'hover:bg-sidebar dark:hover:bg-sidebar-dark'}`}>
                        <span className={`block break-words ${on ? 'font-medium' : ''}`}>{d.title}</span>
                        <span className="mt-0.5 block text-xs text-zinc-500 dark:text-zinc-400">
                          {d.currentVersion ? `Version ${d.currentVersion}` : 'No approved version'}, {d.diagramCount} diagram{d.diagramCount === 1 ? '' : 's'}
                          {/^T[2-4]$/.test(d.riskTier) ? `, risk ${d.riskTier}` : ''}
                        </span>
                        {d.pendingVersion ? <span className="block text-xs text-amber-700 dark:text-amber-400">Version {d.pendingVersion} waiting for approval</span> : null}
                        <time dateTime={d.updatedAt} title={formatDateTime(d.updatedAt)} className="block text-xs text-zinc-400 dark:text-zinc-500">Updated {formatRelative(d.updatedAt)}</time>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </nav>
          <section aria-label="Document" className="min-w-0 lg:border-l lg:border-line lg:pl-8 dark:lg:border-line-dark">{documentId ? <DocumentView documentId={documentId} roles={roles} /> : <p className="muted text-sm">Choose a document on the left.</p>}</section>
        </div>
      ) : null}
      {projectId && tab === 'adrs' ? <section aria-label="Decisions"><AdrPanel projectId={projectId} roles={roles} selected={adrId} onSelect={setAdrId} {...(init.workItemId ? { workItemId: init.workItemId } : {})} /></section> : null}
    </div>
  );
}

function Kinds({ name, kinds, defaults }: { name: string; kinds: ReadonlyArray<readonly [string, string]>; defaults: string[] }) {
  return (
    <fieldset className="flex flex-wrap gap-3 text-sm"><legend className="sr-only">Diagram kinds</legend>
      {kinds.map(([k, label]) => <label key={k} className="flex items-center gap-1"><input type="checkbox" name={name} value={k} defaultChecked={defaults.includes(k)} /> {label}</label>)}
    </fieldset>
  );
}
const checked = (f: FormData, name: string) => f.getAll(name).map(String);

function GenerateForm({ projectId, documentId, onDone }: { projectId: string; documentId: string | null; onDone: (documentId: string) => void }) {
  const utils = trpc.useUtils();
  const m = trpc.architecture.generateFromRepo.useMutation({ onSuccess: async (r) => { await utils.architecture.invalidate(); if (!r.warnings.length) onDone(r.document.documentId); } });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const into = String(f.get('target')) === 'current' && documentId;
    m.mutate({ projectId, repo: String(f.get('repo') ?? '').trim(), kinds: checked(f, 'kinds') as Array<'erd' | 'api' | 'c4_container'>, useKnowledgeGraph: f.get('kg') === 'on', ...(into ? { documentId } : {}), ...(String(f.get('title') ?? '').trim() ? { title: String(f.get('title')).trim() } : {}) });
  }
  return (
    <form onSubmit={submit} className={`${PANEL} space-y-3`} aria-label="Generate architecture from repository">
      <h2 className="text-base font-semibold">Generate from repository</h2>
      <p className="text-sm text-zinc-600 dark:text-zinc-400">Builds diagrams straight from the repository: ERD from <span className="mono">db/postgres/migrations/*.sql</span>, API from <span className="mono">api/proto/**/*.proto</span>, containers from the services layout. No LLM involved.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-sm">Repository (configured in the AI service) <input name="repo" required defaultValue="msn-aisdlc" className="font-mono" /></label>
        <label className="flex flex-col gap-1 text-sm">Title (new document) <input name="title" maxLength={300} placeholder="<repo> architecture" /></label>
      </div>
      <Kinds name="kinds" kinds={REPO_KINDS} defaults={['erd', 'api', 'c4_container']} />
      <div className="flex flex-wrap gap-4 text-sm">
        <label className="flex items-center gap-1"><input type="checkbox" name="kg" defaultChecked /> Link components to code via the knowledge graph index</label>
        {documentId ? <label className="flex items-center gap-1"><input type="radio" name="target" value="current" /> New version of the selected document</label> : null}
        <label className="flex items-center gap-1"><input type="radio" name="target" value="new" defaultChecked /> New document</label>
      </div>
      <div className="flex items-center gap-2"><button className="btn-brand" disabled={m.isPending}>{m.isPending ? 'Generating…' : 'Generate'}</button><MutationStatus error={m.error} pending={m.isPending} /></div>
      {m.data ? <Notice tone={m.data.warnings.length ? 'warn' : 'ok'}>
        {m.data.unchanged ? 'Repository unchanged since the current version. No new version created.' : `Saved v${m.data.version?.version} (${m.data.generator}); ${m.data.links} code link${m.data.links === 1 ? '' : 's'} updated.`}
        {m.data.warnings.length ? <><br />Warnings: {m.data.warnings.join('; ')} <button type="button" className="underline" onClick={() => onDone(m.data!.document.documentId)}>Open document</button></> : null}
      </Notice> : null}
    </form>
  );
}

function DraftForm({ workItemId, documentId, onDone }: { workItemId: string | null; documentId: string | null; onDone: (documentId: string | null) => void }) {
  const utils = trpc.useUtils();
  const m = trpc.architecture.draftFromWorkItem.useMutation({ onSuccess: () => utils.architecture.invalidate() });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    m.mutate({ workItemId: String(f.get('wi') ?? '').trim(), kinds: checked(f, 'kinds') as Array<'c4_context'>, includeAdrs: f.get('adrs') === 'on', ...(String(f.get('target')) === 'current' && documentId ? { documentId } : {}) });
  }
  return (
    <form onSubmit={submit} className={`${PANEL} space-y-3`} aria-label="Draft architecture from a work item">
      <h2 className="text-base font-semibold">Draft from a work item</h2>
      <p className="text-sm text-zinc-600 dark:text-zinc-400">The Architect Agent drafts diagrams and decisions (ADRs) from the work item spec. ADRs stay <em>proposed</em> until approved.</p>
      <label className="flex flex-col gap-1 text-sm sm:max-w-md">Work item id <input name="wi" required defaultValue={workItemId ?? ''} className="font-mono" placeholder="wi_…" /></label>
      <Kinds name="kinds" kinds={DRAFT_KINDS} defaults={['c4_context', 'c4_container', 'sequence']} />
      <div className="flex flex-wrap gap-4 text-sm">
        <label className="flex items-center gap-1"><input type="checkbox" name="adrs" defaultChecked /> Draft ADRs</label>
        {documentId ? <label className="flex items-center gap-1"><input type="radio" name="target" value="current" /> New version of the selected document</label> : null}
        <label className="flex items-center gap-1"><input type="radio" name="target" value="new" defaultChecked /> New document</label>
      </div>
      <div className="flex items-center gap-2"><button className="btn" disabled={m.isPending}>{m.isPending ? 'Drafting…' : 'Draft'}</button><MutationStatus error={m.error} pending={m.isPending} /></div>
      {m.data ? <Notice tone={m.data.warnings.length ? 'warn' : 'ok'}>
        {m.data.version ? `Saved v${m.data.version.version} (${m.data.generator}). ` : m.data.unchanged ? 'No change to the document. ' : 'No diagrams drafted. '}
        {m.data.adrs.length ? `${m.data.adrs.length} ADR proposal${m.data.adrs.length === 1 ? '' : 's'} created. ` : ''}
        {m.data.warnings.length ? `Warnings: ${m.data.warnings.join('; ')} ` : ''}
        {m.data.document ? <button type="button" className="underline" onClick={() => onDone(m.data!.document!.documentId)}>Open document</button> : null}
      </Notice> : null}
    </form>
  );
}

function NewDocumentForm({ projectId, onDone }: { projectId: string; onDone: (documentId: string) => void }) {
  const utils = trpc.useUtils();
  const m = trpc.architecture.documents.create.useMutation({ onSuccess: async (d) => { await utils.architecture.documents.list.invalidate(); onDone(d.document.documentId); } });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const tier = String(f.get('riskTier') ?? '');
    m.mutate({ projectId, title: String(f.get('title') ?? '').trim(), description: String(f.get('description') ?? ''), ...(tier ? { riskTier: tier as (typeof TIERS)[number] } : {}) });
  }
  return (
    <form onSubmit={submit} className={`${PANEL} grid gap-3 sm:grid-cols-2`} aria-label="New architecture document">
      <h2 className="text-base font-semibold sm:col-span-2">New document</h2>
      <label className="flex flex-col gap-1 text-sm">Title <input name="title" required maxLength={300} /></label>
      <label className="flex flex-col gap-1 text-sm">Risk tier <select name="riskTier" defaultValue=""><option value="">Project default</option>{TIERS.map((t) => <option key={t}>{t}</option>)}</select></label>
      <label className="flex flex-col gap-1 text-sm sm:col-span-2">Description <textarea name="description" rows={2} maxLength={4000} /></label>
      <p className="muted text-xs sm:col-span-2">T2+ documents: every new version waits for an approval in the Inbox before it becomes current.</p>
      <div className="flex items-center gap-2 sm:col-span-2"><button className="btn" disabled={m.isPending}>Create document</button><MutationStatus error={m.error} pending={m.isPending} /></div>
    </form>
  );
}
