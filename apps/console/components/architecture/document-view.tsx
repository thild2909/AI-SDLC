'use client';
/** One architecture document: diagrams (SVG + node side panel), Mermaid source, version history, visual diff, editing. */
import Link from 'next/link';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, DataBlock, Empty, ErrorPanel, Level, Mono, Skeleton, Time } from '@/components/ui';
import { archStatusKey, defaultDiffPair, KIND_LABEL, searchNodes, type DiagramKind, type DiagramModel } from '@/lib/architecture';
import { describeError } from '@/lib/errors';
import { trpc } from '@/lib/trpc/react';
import { DiagramSvg } from './diagram-svg';
import { DiffView } from './diff-view';
import { NodePanel } from './node-panel';
import type { DocDetail, Roles } from './types';

type Mode = 'diagram' | 'mermaid' | 'history' | 'diff' | 'edit';
const TIERS = ['T0', 'T1', 'T2', 'T3', 'T4'] as const;
const VERSION_STATUS: Record<string, string> = { draft: 'draft', pending_approval: 'waiting for approval', approved: 'approved', superseded: 'replaced by a newer version', rejected: 'rejected' };

export function DocumentView({ documentId, roles }: { documentId: string; roles: Roles }) {
  const [version, setVersion] = useState<number | undefined>(undefined);
  const q = trpc.architecture.documents.get.useQuery({ id: documentId, ...(version ? { version } : {}) });
  const [mode, setMode] = useState<Mode>('diagram');
  const [diagramKey, setDiagramKey] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [diffPair, setDiffPair] = useState<{ from: number; to: number } | null>(null);
  useEffect(() => { setVersion(undefined); setMode('diagram'); setDiagramKey(null); setSelected(null); setDiffPair(null); }, [documentId]);
  const d = q.data;
  const diagram = d?.diagrams.find((x) => x.key === diagramKey) ?? d?.diagrams[0] ?? null;
  const model = (diagram?.model ?? { nodes: [], edges: [] }) as DiagramModel;
  const hits = useMemo(() => searchNodes(model, search), [model, search]);

  if (q.isLoading) return <Skeleton lines={6} />;
  if (q.error) return <ErrorPanel error={describeError(q.error)} context="architecture.documents.get" />;
  if (!d) return null;
  const doc = d.document;
  const pair = diffPair ?? defaultDiffPair(d.versions.map((v) => v.version), d.version?.version ?? null);
  const tabs: Array<[Mode, string, boolean]> = [['diagram', 'Diagram', true], ['mermaid', 'Mermaid', true], ['history', `History (${d.versions.length})`, true], ['diff', 'Compare', !!pair], ['edit', 'Edit', roles.canWrite]];

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xl font-semibold break-words">{doc.title}</h2>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            {d.version
              ? <>Version {d.version.version}, {d.version.version === doc.currentVersion ? 'current' : VERSION_STATUS[d.version.status] ?? d.version.status.replace(/_/g, ' ')}</>
              : 'No version yet'}
            {/^T[2-4]$/.test(doc.riskTier) ? <span title="New versions of T2+ documents need an approval before they become current">. Risk {doc.riskTier}</span> : null}
            {doc.currentVersion && d.version && d.version.version !== doc.currentVersion
              ? <>. <button type="button" className="underline underline-offset-2 hover:text-ink dark:hover:text-white" onClick={() => setVersion(undefined)}>Show current version {doc.currentVersion}</button></> : null}
          </p>
          {doc.description ? <p className="mt-2 max-w-[68ch] text-sm">{doc.description}</p> : null}
        </div>
        {doc.workItemId ? <Link href={`/work/${encodeURIComponent(doc.workItemId)}`} className="text-sm">Open the work item</Link> : null}
      </header>
      {doc.pendingVersion ? (
        <p className="border-l-[3px] border-amber-500 pl-4 text-sm dark:border-amber-400">
          Version {doc.pendingVersion} is waiting for approval. It becomes current once an approver accepts it in the <Link href="/inbox">inbox</Link>.
        </p>
      ) : null}

      <div role="tablist" aria-label="Document views" className="flex flex-wrap gap-1 border-b border-line dark:border-line-dark">
        {tabs.filter(([, , show]) => show).map(([m, label]) => (
          <button key={m} type="button" role="tab" aria-selected={mode === m} onClick={() => setMode(m)}
            className="tab">{label}</button>
        ))}
      </div>

      {mode === 'diagram' || mode === 'mermaid' ? (
        !d.diagrams.length ? <Empty>No diagrams in this version yet. {roles.canWrite ? 'Use “Generate from repo”, “Draft from work item” or the Edit tab to add one.' : ''}</Empty> : (
          <>
            <div role="tablist" aria-label="Diagrams" className="flex flex-wrap gap-1">
              {d.diagrams.map((g) => (
                <button key={g.key} type="button" role="tab" aria-selected={diagram?.key === g.key} onClick={() => { setDiagramKey(g.key); setSelected(null); }}
                  className="pill px-3 py-1 text-xs">
                  {g.title} <span className="opacity-60">({KIND_LABEL[g.kind as DiagramKind] ?? g.kind})</span>
                </button>
              ))}
            </div>
            {diagram && mode === 'diagram' ? (
              <div className={`grid gap-4 ${selected ? 'xl:grid-cols-[minmax(0,1fr)_340px]' : ''}`}>
                <div className="min-w-0 space-y-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <label className="flex items-center gap-1">Find <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="name, id, technology" className="!py-0.5" /></label>
                    {search ? <span aria-live="polite" className="muted">{hits.length} match{hits.length === 1 ? '' : 'es'}{hits.length ? ': ' : ''}{hits.slice(0, 8).map((h) => <button key={h} type="button" className="mr-1 underline decoration-dotted" onClick={() => setSelected(h)}>{model.nodes.find((n) => n.id === h)?.label ?? h}</button>)}</span> : null}
                    <span className="muted ml-auto">{model.nodes.length} elements, {model.edges.length} relations{diagram.sources.length ? `, from ${diagram.sources.length} source file${diagram.sources.length === 1 ? '' : 's'}` : ''}</span>
                  </div>
                  <DiagramSvg kind={diagram.kind as DiagramKind} model={model} selected={selected} highlight={hits} onSelect={setSelected} label={diagram.title} />
                </div>
                {selected ? <div className="card"><NodePanel projectId={doc.projectId} kind={diagram.kind as DiagramKind} model={model} nodeId={selected} onSelect={setSelected} roles={roles} onClose={() => setSelected(null)} /></div> : null}
              </div>
            ) : null}
            {diagram && mode === 'mermaid' ? <MermaidSource text={diagram.mermaid} sources={diagram.sources} hash={diagram.modelHash} /> : null}
            {d.version?.summary ? <DataBlock value={d.version.summary} label="Version summary" /> : null}
          </>
        )
      ) : null}

      {mode === 'history' ? (
        <div className="-mx-4 overflow-x-auto px-4" role="region" aria-label="Version history" tabIndex={0}>
          <table className="tbl">
            <thead><tr><th scope="col">Version</th><th scope="col">Status</th><th scope="col">Source</th><th scope="col">Message</th><th scope="col">By</th><th scope="col">When</th><th scope="col">Hash</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {d.versions.map((v) => (
                <tr key={v.version} className={v.version === d.version?.version ? 'bg-hover dark:bg-hover-dark' : ''}>
                  <td className="font-semibold">v{v.version}{v.parentVersion ? <span className="muted text-xs"> ← v{v.parentVersion}</span> : null}</td>
                  <td><Badge value={archStatusKey(v.status)} label={v.status.replace('_', ' ')} />{v.decidedBy && v.status !== 'superseded' ? <div className="muted text-xs">{v.decidedBy}</div> : null}</td>
                  <td>{v.source}{v.generator ? <div className="mono muted">{v.generator}</div> : null}{v.workItemId ? <div><Link href={`/work/${encodeURIComponent(v.workItemId)}`} className="text-xs">{v.workItemId}</Link></div> : null}</td>
                  <td className="max-w-xs break-words">{v.message || <span className="muted">-</span>}<div className="muted text-xs">{v.diagramCount} diagram{v.diagramCount === 1 ? '' : 's'}</div></td>
                  <td className="mono">{v.createdBy}</td>
                  <td><Time iso={v.createdAt} /></td>
                  <td><Mono title={v.contentHash}>{v.contentHash.slice(0, 12)}</Mono></td>
                  <td className="whitespace-nowrap">
                    <button type="button" className="btn-secondary !py-0.5 text-xs" onClick={() => { setVersion(v.version); setMode('diagram'); }}>View</button>{' '}
                    {v.parentVersion || d.versions.some((x) => x.version < v.version) ? <button type="button" className="btn-secondary !py-0.5 text-xs" onClick={() => { setDiffPair({ from: v.parentVersion ?? v.version - 1, to: v.version }); setMode('diff'); }}>Diff</button> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!d.versions.length ? <Empty>No versions yet.</Empty> : null}
        </div>
      ) : null}

      {mode === 'diff' && pair ? <DiffView key={`${pair.from}-${pair.to}`} documentId={documentId} versions={d.versions} initial={pair} /> : null}
      {mode === 'edit' && roles.canWrite ? <EditDocument detail={d} roles={roles} onSaved={(v) => { setVersion(v); setMode('diagram'); }} /> : null}
    </div>
  );
}

function MermaidSource({ text, sources, hash }: { text: string; sources: string[]; hash: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <button type="button" className="btn-secondary text-xs" onClick={() => { void navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); }}>Copy Mermaid</button>
        <span aria-live="polite" className="muted text-xs">{copied ? 'Copied.' : 'Rendered by the platform from the typed model (escaped).'}</span>
      </div>
      <pre className="max-h-[60vh] overflow-auto rounded-md bg-bubble p-3 font-mono text-xs dark:bg-bubble-dark">{text}</pre>
      <p className="muted text-xs">Model hash <Mono>{hash.slice(0, 16)}</Mono>{sources.length ? <> · sources: {sources.slice(0, 20).map((s) => <Mono key={s}>{s} </Mono>)}{sources.length > 20 ? `… +${sources.length - 20}` : ''}</> : null}</p>
    </div>
  );
}

function EditDocument({ detail, roles, onSaved }: { detail: DocDetail; roles: Roles; onSaved: (version: number) => void }) {
  const utils = trpc.useUtils();
  const doc = detail.document;
  const initial = useMemo(() => JSON.stringify(detail.diagrams.map((g) => ({ key: g.key, kind: g.kind, title: g.title, model: g.model, sources: g.sources })), null, 2), [detail]);
  const [text, setText] = useState(initial);
  const [parseError, setParseError] = useState<string | null>(null);
  const save = trpc.architecture.documents.saveVersion.useMutation({
    onSuccess: async (r) => { await utils.architecture.invalidate(); onSaved(r.saved.version); },
  });
  const update = trpc.architecture.documents.update.useMutation({ onSuccess: () => utils.architecture.invalidate() });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    let diagrams: unknown;
    try { diagrams = JSON.parse(text); setParseError(null); } catch (err) { setParseError(`Invalid JSON: ${(err as Error).message}`); return; }
    if (!Array.isArray(diagrams)) { setParseError('Expected a JSON array of diagrams'); return; }
    save.mutate({ id: doc.documentId, version: { baseVersion: doc.latestVersion, diagrams, summary: String(f.get('summary') ?? ''), message: String(f.get('message') ?? '') } });
  }
  function submitMeta(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const tier = String(f.get('riskTier')) as (typeof TIERS)[number];
    update.mutate({ id: doc.documentId, patch: { title: String(f.get('title') ?? '').trim(), description: String(f.get('description') ?? ''), ...(tier !== doc.riskTier ? { riskTier: tier } : {}) } });
  }
  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <form onSubmit={submit} aria-label="Save a new version" className="space-y-2">
        <p className="text-sm">Saving creates <strong>v{doc.latestVersion + 1}</strong> (versions are immutable){doc.approvalRequired ? <>. This document is <Level value={doc.riskTier} />, so the new version needs an approval first.</> : '.'}</p>
        <label className="flex flex-col gap-1 text-sm">Diagrams (JSON: <span className="mono">[{'{'}key, kind, title, model{'}'}]</span>)
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={18} spellCheck={false} className="font-mono text-xs" />
        </label>
        <label className="flex flex-col gap-1 text-sm">Summary <textarea name="summary" rows={2} defaultValue={detail.version?.summary ?? ''} maxLength={20_000} /></label>
        <label className="flex flex-col gap-1 text-sm">Change message <input name="message" maxLength={2000} placeholder="What changed and why" /></label>
        {parseError ? <p role="alert" className="text-sm text-red-700 dark:text-red-300">{parseError}</p> : null}
        <div className="flex items-center gap-2"><button className="btn" disabled={save.isPending || !!doc.pendingVersion}>Save version</button><MutationStatus error={save.error} pending={save.isPending} />
          {doc.pendingVersion ? <span className="muted text-xs">Blocked: v{doc.pendingVersion} awaits approval.</span> : null}</div>
      </form>
      <form onSubmit={submitMeta} aria-label="Document settings" className="space-y-2">
        <h3 className="text-sm font-semibold">Settings</h3>
        <label className="flex flex-col gap-1 text-sm">Title <input name="title" required maxLength={300} defaultValue={doc.title} /></label>
        <label className="flex flex-col gap-1 text-sm">Description <textarea name="description" rows={3} maxLength={4000} defaultValue={doc.description} /></label>
        <label className="flex flex-col gap-1 text-sm">Risk tier
          <select name="riskTier" defaultValue={doc.riskTier}>{TIERS.map((t) => <option key={t}>{t}</option>)}</select>
        </label>
        {!roles.canApprove && doc.approvalRequired ? <p className="muted text-xs">Lowering the tier of a T2+ document requires lead, approver or admin.</p> : null}
        <div className="flex items-center gap-2"><button className="btn-secondary" disabled={update.isPending}>Update</button><MutationStatus error={update.error} pending={update.isPending} success={update.isSuccess ? 'Saved.' : null} /></div>
      </form>
    </div>
  );
}
