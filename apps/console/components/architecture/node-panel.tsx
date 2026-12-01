'use client';
/** Side panel for the selected diagram element: properties, attributes, relations and component → code links. */
import { useState, type FormEvent } from 'react';
import { MutationStatus } from '@/components/mutation-status';
import { DataBlock, Empty, Mono, Skeleton } from '@/components/ui';
import { edgesOf, parseList, type DiagramKind, type DiagramModel } from '@/lib/architecture';
import { describeError } from '@/lib/errors';
import { trpc } from '@/lib/trpc/react';
import type { Roles } from './types';

interface Column { name?: unknown; type?: unknown; nullable?: unknown; pk?: unknown; default?: unknown; references?: unknown }
interface Rpc { name?: unknown; request?: unknown; response?: unknown; clientStreaming?: unknown; serverStreaming?: unknown }
interface Field { name?: unknown; type?: unknown; number?: unknown; label?: unknown }
const s = (v: unknown) => (v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v));

export function NodePanel({ projectId, kind, model, nodeId, onSelect, roles, onClose }: {
  projectId: string; kind: DiagramKind; model: DiagramModel; nodeId: string; onSelect: (id: string) => void; roles: Roles; onClose: () => void;
}) {
  const node = model.nodes.find((n) => n.id === nodeId);
  const links = trpc.architecture.links.list.useQuery({ projectId, componentKey: nodeId }, { enabled: !!node });
  const [adding, setAdding] = useState(false);
  if (!node) return <Empty>The selected element is not part of this version.</Empty>;
  const rel = edgesOf(model, node.id);
  const { columns, rpcs, fields, ...rest } = node.attributes as { columns?: Column[]; rpcs?: Rpc[]; fields?: Field[] } & Record<string, unknown>;
  return (
    <aside aria-label={`Details of ${node.label}`} className="space-y-4 text-sm">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="eyebrow">{node.type.replace(/_/g, ' ')}{node.group ? ` · ${node.group}` : ''}</p>
          <h3 className="break-words text-base font-semibold">{node.label}</h3>
          <Mono>{node.id}</Mono>
        </div>
        <button type="button" className="btn-ghost text-xs" onClick={onClose} aria-label="Close details">Close</button>
      </div>
      {node.technology ? <p><span className="muted">Technology:</span> {node.technology}</p> : null}
      {node.description ? <p className="whitespace-pre-wrap break-words">{node.description}</p> : null}
      {node.tags.length ? <p className="flex flex-wrap gap-1">{node.tags.map((t) => <span key={t} className="rounded bg-zinc-100 px-1.5 py-0.5 text-xs dark:bg-zinc-800">{t}</span>)}</p> : null}

      {Array.isArray(columns) && columns.length ? (
        <div className="-mx-1 overflow-x-auto" role="region" aria-label="Columns" tabIndex={0}>
          <table className="tbl text-xs"><thead><tr><th scope="col">Column</th><th scope="col">Type</th><th scope="col">Null</th><th scope="col">Key / ref</th></tr></thead>
            <tbody>{columns.map((c, i) => <tr key={i}><td className="mono">{s(c.name)}</td><td className="mono">{s(c.type)}</td><td>{c.nullable === false ? 'no' : 'yes'}</td><td className="mono">{[c.pk === true ? 'PK' : '', s(c.references)].filter(Boolean).join(' → ')}</td></tr>)}</tbody>
          </table>
        </div>
      ) : null}
      {Array.isArray(rpcs) && rpcs.length ? (
        <ul className="space-y-1" aria-label="RPCs">{rpcs.map((r, i) => <li key={i} className="mono break-all">{s(r.name)}({r.clientStreaming === true ? 'stream ' : ''}{s(r.request)}) → {r.serverStreaming === true ? 'stream ' : ''}{s(r.response)}</li>)}</ul>
      ) : null}
      {Array.isArray(fields) && fields.length ? (
        <ul className="space-y-0.5" aria-label="Fields">{fields.map((f, i) => <li key={i} className="mono break-all">{s(f.number) ? `${s(f.number)}. ` : ''}{s(f.label) && s(f.label) !== 'optional' ? `${s(f.label)} ` : ''}{s(f.type)} {s(f.name)}</li>)}</ul>
      ) : null}
      {Object.keys(rest).length ? <DataBlock value={rest} label="Attributes" /> : null}

      <div>
        <h4 className="eyebrow mb-1">Relations</h4>
        {rel.outgoing.length + rel.incoming.length === 0 ? <p className="muted">None.</p> : (
          <ul className="space-y-1">
            {rel.outgoing.map((e) => <li key={`o-${e.id}`}>→ <button type="button" className="text-left underline decoration-dotted" onClick={() => onSelect(e.other)}>{e.otherLabel}</button>{e.label ? <span className="muted"> · {e.label}</span> : null}</li>)}
            {rel.incoming.map((e) => <li key={`i-${e.id}`}>← <button type="button" className="text-left underline decoration-dotted" onClick={() => onSelect(e.other)}>{e.otherLabel}</button>{e.label ? <span className="muted"> · {e.label}</span> : null}</li>)}
          </ul>
        )}
      </div>

      <div>
        <div className="mb-1 flex items-center justify-between"><h4 className="eyebrow">Code</h4>{roles.canWrite ? <button type="button" className="btn-ghost text-xs" onClick={() => setAdding((v) => !v)} aria-expanded={adding}>{adding ? 'Cancel' : 'Link code'}</button> : null}</div>
        {links.isLoading ? <Skeleton lines={2} /> : links.error ? <p role="alert" className="text-red-700 dark:text-red-300">{describeError(links.error).message}</p>
          : !links.data?.items.length ? <p className="muted">No code linked to this element yet.</p> : (
            <ul className="space-y-2">
              {links.data.items.map((l) => (
                <li key={l.linkId} className="rounded-md border border-zinc-200 p-2 dark:border-zinc-800">
                  <p><span className="font-medium">{l.repo}</span> <span className="muted text-xs">· {l.source}</span></p>
                  {l.paths.length ? <ul className="mt-1">{l.paths.map((p) => <li key={p} className="mono break-all">{p}</li>)}</ul> : null}
                  {l.owners.length ? <p className="mt-1 text-xs"><span className="muted">Owners:</span> {l.owners.join(', ')}</p> : <p className="muted mt-1 text-xs">No owners recorded.</p>}
                </li>
              ))}
            </ul>
          )}
        {adding ? <LinkCodeForm projectId={projectId} componentKey={node.id} onDone={() => setAdding(false)} /> : null}
      </div>
      <p className="muted text-xs">Kind: {kind}. Text shown here comes from the model and is displayed as data.</p>
    </aside>
  );
}

function LinkCodeForm({ projectId, componentKey, onDone }: { projectId: string; componentKey: string; onDone: () => void }) {
  const utils = trpc.useUtils();
  const m = trpc.architecture.links.upsert.useMutation({ onSuccess: async () => { await utils.architecture.links.list.invalidate(); onDone(); } });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    m.mutate({ projectId, componentKey, repo: String(f.get('repo') ?? '').trim(), paths: parseList(String(f.get('paths') ?? '')), owners: parseList(String(f.get('owners') ?? '')) });
  }
  return (
    <form onSubmit={submit} className="mt-2 grid gap-2" aria-label="Link code to element">
      <label className="flex flex-col gap-1 text-xs">Repository <input name="repo" required maxLength={300} defaultValue="msn-aisdlc" className="font-mono" /></label>
      <label className="flex flex-col gap-1 text-xs">Paths (comma or newline separated, repo-relative) <textarea name="paths" rows={2} className="font-mono" /></label>
      <label className="flex flex-col gap-1 text-xs">Owners <input name="owners" placeholder="@team, @person" /></label>
      <div className="flex items-center gap-2"><button className="btn text-xs" disabled={m.isPending}>Save link</button><MutationStatus error={m.error} pending={m.isPending} /></div>
    </form>
  );
}
