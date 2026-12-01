'use client';
/** ADRs of a project: list (status filter), detail with lifecycle actions, create / edit / supersede, work-item links. */
import Link from 'next/link';
import { useEffect, useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { Badge, Empty, ErrorPanel, Mono, Notice, Skeleton, Time } from '@/components/ui';
import { adrActions, archStatusKey, type AdrStatus } from '@/lib/architecture';
import { describeError } from '@/lib/errors';
import { trpc } from '@/lib/trpc/react';
import type { AdrDetail, AdrRow, CreateAdr, Roles } from './types';

const STATUSES: AdrStatus[] = ['proposed', 'accepted', 'superseded', 'deprecated'];
const adrLabel = (a: { number: number; title: string }) => `ADR-${String(a.number).padStart(3, '0')} ${a.title}`;

export function AdrPanel({ projectId, roles, selected, onSelect, workItemId }: { projectId: string; roles: Roles; selected: string | null; onSelect: (id: string | null) => void; workItemId?: string }) {
  const [status, setStatus] = useState<AdrStatus | ''>('');
  const [creating, setCreating] = useState<null | { supersedes?: AdrRow }>(null);
  const list = trpc.architecture.adrs.list.useQuery({ projectId, ...(status ? { status } : {}) });
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(240px,320px)_minmax(0,1fr)]">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1 text-sm">Status
            <select value={status} onChange={(e) => setStatus(e.target.value as AdrStatus | '')}><option value="">All</option>{STATUSES.map((s) => <option key={s}>{s}</option>)}</select>
          </label>
          {roles.canWrite ? <button type="button" className="btn ml-auto text-xs" onClick={() => { setCreating({}); onSelect(null); }}>New ADR</button> : null}
        </div>
        {list.isLoading ? <Skeleton lines={4} /> : list.error ? <ErrorPanel error={describeError(list.error)} context="architecture.adrs.list" /> : !list.data?.items.length ? <Empty>No ADRs{status ? ` with status ${status}` : ''} in this project yet.</Empty> : (
          <ul className="space-y-1" aria-label="Architecture decision records">
            {list.data.items.map((a) => (
              <li key={a.adrId}>
                <button type="button" onClick={() => { onSelect(a.adrId); setCreating(null); }} aria-current={selected === a.adrId}
                  className={`w-full rounded-lg px-3 py-2 text-left text-sm ring-1 ring-inset ${selected === a.adrId ? 'bg-indigo-50 ring-indigo-300 dark:bg-indigo-950/50 dark:ring-indigo-700' : 'ring-zinc-200 hover:bg-zinc-50 dark:ring-zinc-800 dark:hover:bg-zinc-800/60'}`}>
                  <span className="flex items-center justify-between gap-2"><span className="mono">ADR-{String(a.number).padStart(3, '0')}</span><Badge value={archStatusKey(a.status)} label={a.status} /></span>
                  <span className="mt-0.5 block break-words font-medium">{a.title}</span>
                  {a.pendingApprovalId ? <span className="text-xs text-amber-800 dark:text-amber-300">awaiting acceptance</span> : null}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="min-w-0">
        {creating ? <AdrForm projectId={projectId} supersedes={creating.supersedes} workItemId={workItemId} onDone={(id) => { setCreating(null); onSelect(id); }} onCancel={() => setCreating(null)} />
          : selected ? <AdrView adrId={selected} roles={roles} onSupersede={(a) => setCreating({ supersedes: a })} onSelect={onSelect} />
            : <Empty>Select an ADR to see its context, options, decision and consequences.</Empty>}
      </div>
    </div>
  );
}

function AdrView({ adrId, roles, onSupersede, onSelect }: { adrId: string; roles: Roles; onSupersede: (a: AdrRow) => void; onSelect: (id: string) => void }) {
  const utils = trpc.useUtils();
  const q = trpc.architecture.adrs.get.useQuery({ id: adrId });
  const [editing, setEditing] = useState(false);
  const [reason, setReason] = useState('');
  const tr = trpc.architecture.adrs.transition.useMutation({ onSuccess: () => utils.architecture.adrs.invalidate() });
  const link = trpc.architecture.adrs.linkWorkItem.useMutation({ onSuccess: () => utils.architecture.adrs.invalidate() });
  useEffect(() => { setEditing(false); setReason(''); }, [adrId]);
  if (q.isLoading) return <Skeleton lines={6} />;
  if (q.error) return <ErrorPanel error={describeError(q.error)} context="architecture.adrs.get" />;
  const a = q.data!;
  const can = adrActions(a, roles);
  if (editing) return <AdrForm projectId={a.projectId} existing={a} onDone={() => setEditing(false)} onCancel={() => setEditing(false)} />;
  return (
    <article className="space-y-4" aria-labelledby={`adr-${a.adrId}`}>
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 id={`adr-${a.adrId}`} className="break-words text-lg font-semibold">{adrLabel(a)}</h2>
          <p className="muted mt-0.5 flex flex-wrap items-center gap-2 text-xs"><Badge value={archStatusKey(a.status)} label={a.status} /> rev {a.revision} · {a.source} · by <Mono>{a.createdBy}</Mono> · <Time iso={a.createdAt} /></p>
        </div>
        <div className="flex flex-wrap gap-2">
          {can.edit ? <button type="button" className="btn-secondary text-xs" onClick={() => setEditing(true)}>Edit</button> : null}
          {can.supersede ? <button type="button" className="btn-secondary text-xs" onClick={() => onSupersede(a)}>Supersede…</button> : null}
        </div>
      </header>
      {can.awaitingApproval ? <Notice tone="warn">Awaiting acceptance: an approver (not the requester) decides it in the <Link href="/inbox">Inbox</Link>. The ADR cannot be edited meanwhile.</Notice> : null}
      {a.lastDecision && a.status === 'proposed' ? <Notice tone={a.lastDecision.decision === 'approved' ? 'ok' : 'bad'}>Last acceptance request was {a.lastDecision.decision}{a.lastDecision.by ? ` by ${a.lastDecision.by}` : ''}{a.lastDecision.rationale ? `: ${a.lastDecision.rationale}` : ''}.</Notice> : null}
      {a.related.length ? (
        <p className="text-sm">{a.related.map((r) => <span key={r.adrId} className="mr-3">{r.adrId === a.supersedesAdrId ? 'Supersedes' : 'Superseded by'} <button type="button" className="underline decoration-dotted" onClick={() => onSelect(r.adrId)}>{adrLabel(r)}</button> <Badge value={archStatusKey(r.status)} label={r.status} /></span>)}</p>
      ) : null}
      <Block title="Context" text={a.context} />
      <div>
        <h3 className="eyebrow mb-1">Options considered</h3>
        {!a.options.length ? <p className="muted text-sm">None recorded.</p> : (
          <ol className="grid gap-2 md:grid-cols-2">
            {a.options.map((o, i) => (
              <li key={i} className="rounded-lg border border-zinc-200 p-3 text-sm dark:border-zinc-800">
                <p className="font-medium">{o.title}</p>
                {o.pros.length ? <ul className="mt-1 text-xs">{o.pros.map((p, j) => <li key={j} className="text-emerald-800 dark:text-emerald-300">+ {p}</li>)}</ul> : null}
                {o.cons.length ? <ul className="mt-1 text-xs">{o.cons.map((p, j) => <li key={j} className="text-red-800 dark:text-red-300">− {p}</li>)}</ul> : null}
              </li>
            ))}
          </ol>
        )}
      </div>
      <Block title="Decision" text={a.decision} />
      <Block title="Consequences" text={a.consequences} />
      <div>
        <h3 className="eyebrow mb-1">Work items</h3>
        {a.workItemIds.length ? <ul className="flex flex-wrap gap-2 text-sm">{a.workItemIds.map((w) => (
          <li key={w} className="flex items-center gap-1"><Link href={`/work/${encodeURIComponent(w)}`}>{w}</Link>
            {roles.canWrite ? <button type="button" className="btn-ghost !px-1 !py-0 text-xs" aria-label={`Unlink ${w}`} onClick={() => link.mutate({ id: a.adrId, workItemId: w, link: false })}>×</button> : null}</li>
        ))}</ul> : <p className="muted text-sm">Not linked to any work item.</p>}
        {roles.canWrite ? (
          <form className="mt-2 flex flex-wrap items-center gap-2" aria-label="Link a work item" onSubmit={(e) => { e.preventDefault(); const v = String(new FormData(e.currentTarget).get('wi') ?? '').trim(); if (v) link.mutate({ id: a.adrId, workItemId: v, link: true }); e.currentTarget.reset(); }}>
            <label className="flex items-center gap-1 text-xs">Work item id <input name="wi" className="font-mono !py-0.5" placeholder="wi_…" /></label>
            <button className="btn-secondary !py-0.5 text-xs" disabled={link.isPending}>Link</button><MutationStatus error={link.error} pending={link.isPending} />
          </form>
        ) : null}
      </div>
      {can.requestAcceptance || can.deprecate ? (
        <div className="space-y-2 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
          <label className="flex flex-col gap-1 text-sm">Reason (recorded with the request / deprecation) <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} /></label>
          <div className="flex flex-wrap items-center gap-2">
            {can.requestAcceptance ? <button type="button" className="btn" disabled={tr.isPending} onClick={() => tr.mutate({ id: a.adrId, transition: { action: 'request_acceptance', ...(reason ? { reason } : {}) } })}>Request acceptance</button> : null}
            {can.deprecate ? <button type="button" className="btn-danger" disabled={tr.isPending} onClick={() => { if (window.confirm(`Deprecate ${adrLabel(a)}?`)) tr.mutate({ id: a.adrId, transition: { action: 'deprecate', ...(reason ? { reason } : {}) } }); }}>Deprecate</button> : null}
            <MutationStatus error={tr.error} pending={tr.isPending} success={tr.data?.inboxItemId ? 'Approval requested — it is in the Inbox.' : tr.isSuccess ? 'Done.' : null} />
          </div>
        </div>
      ) : roles.canWrite && a.status === 'proposed' && !roles.canApprove ? <p className="muted text-xs">Requesting acceptance requires the lead, approver or admin role.</p> : null}
      <p className="muted text-xs">Content hash <Mono>{a.contentHash.slice(0, 16)}</Mono> — the Inbox approval pins this hash.</p>
    </article>
  );
}

function Block({ title, text }: { title: string; text: string }) {
  return <div><h3 className="eyebrow mb-1">{title}</h3>{text.trim() ? <p className="whitespace-pre-wrap break-words text-sm">{text}</p> : <p className="muted text-sm">—</p>}</div>;
}

interface OptionDraft { title: string; pros: string; cons: string }
function AdrForm({ projectId, existing, supersedes, workItemId, onDone, onCancel }: { projectId: string; existing?: AdrDetail; supersedes?: AdrRow | undefined; workItemId?: string | undefined; onDone: (id: string) => void; onCancel: () => void }) {
  const utils = trpc.useUtils();
  const [options, setOptions] = useState<OptionDraft[]>(() => existing?.options.length ? existing.options.map((o) => ({ title: o.title, pros: o.pros.join('\n'), cons: o.cons.join('\n') })) : [{ title: '', pros: '', cons: '' }, { title: '', pros: '', cons: '' }]);
  const create = trpc.architecture.adrs.create.useMutation({ onSuccess: async (a) => { await utils.architecture.adrs.invalidate(); onDone(a.adrId); } });
  const update = trpc.architecture.adrs.update.useMutation({ onSuccess: async (a) => { await utils.architecture.adrs.invalidate(); onDone(a.adrId); } });
  const m = existing ? update : create;
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const str = (k: string) => String(f.get(k) ?? '');
    const opts = options.filter((o) => o.title.trim()).map((o) => ({ title: o.title.trim(), pros: o.pros.split('\n').map((x) => x.trim()).filter(Boolean), cons: o.cons.split('\n').map((x) => x.trim()).filter(Boolean) }));
    const body = { title: str('title').trim(), context: str('context'), decision: str('decision'), consequences: str('consequences'), options: opts };
    if (existing) update.mutate({ id: existing.adrId, patch: { revision: existing.revision, ...body } });
    else {
      const input: CreateAdr = { projectId, ...body, workItemIds: workItemId ? [workItemId] : [], ...(supersedes ? { supersedesAdrId: supersedes.adrId } : {}) };
      create.mutate(input);
    }
  }
  return (
    <form onSubmit={submit} className="space-y-3" aria-label={existing ? 'Edit ADR' : 'New ADR'}>
      <h2 className="text-lg font-semibold">{existing ? `Edit ${adrLabel(existing)}` : supersedes ? `New ADR superseding ${adrLabel(supersedes)}` : 'New architecture decision record'}</h2>
      {supersedes ? <p className="muted text-sm">When this ADR is accepted, {adrLabel(supersedes)} becomes <em>superseded</em>.</p> : null}
      <label className="flex flex-col gap-1 text-sm">Title <input name="title" required maxLength={300} defaultValue={existing?.title ?? ''} /></label>
      <label className="flex flex-col gap-1 text-sm">Context <textarea name="context" rows={4} maxLength={20_000} defaultValue={existing?.context ?? ''} /></label>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Options (at least two recommended)</legend>
        {options.map((o, i) => (
          <div key={i} className="grid gap-2 rounded-md border border-zinc-200 p-2 md:grid-cols-3 dark:border-zinc-800">
            <label className="flex flex-col gap-1 text-xs">Option {i + 1} <input value={o.title} onChange={(e) => setOptions((xs) => xs.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)))} maxLength={300} /></label>
            <label className="flex flex-col gap-1 text-xs">Pros (one per line) <textarea rows={2} value={o.pros} onChange={(e) => setOptions((xs) => xs.map((x, j) => (j === i ? { ...x, pros: e.target.value } : x)))} /></label>
            <label className="flex flex-col gap-1 text-xs">Cons (one per line) <textarea rows={2} value={o.cons} onChange={(e) => setOptions((xs) => xs.map((x, j) => (j === i ? { ...x, cons: e.target.value } : x)))} /></label>
          </div>
        ))}
        <button type="button" className="btn-ghost text-xs" onClick={() => setOptions((xs) => [...xs, { title: '', pros: '', cons: '' }])} disabled={options.length >= 20}>Add option</button>
      </fieldset>
      <label className="flex flex-col gap-1 text-sm">Decision <textarea name="decision" rows={3} maxLength={20_000} defaultValue={existing?.decision ?? ''} /></label>
      <label className="flex flex-col gap-1 text-sm">Consequences <textarea name="consequences" rows={3} maxLength={20_000} defaultValue={existing?.consequences ?? ''} /></label>
      {workItemId && !existing ? <p className="muted text-xs">Will be linked to work item <Mono>{workItemId}</Mono>.</p> : null}
      <div className="flex items-center gap-2"><button className="btn" disabled={m.isPending}>{existing ? 'Save (new revision)' : 'Propose ADR'}</button><button type="button" className="btn-ghost" onClick={onCancel}>Cancel</button><MutationStatus error={m.error} pending={m.isPending} /></div>
    </form>
  );
}
