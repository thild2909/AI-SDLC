'use client';
/** Visual before/after diff of two versions (server-side diff from the platform; added green, removed red, changed amber). */
import { useState } from 'react';
import { Badge, ErrorPanel, Skeleton } from '@/components/ui';
import { diffMarks, diffSummary, KIND_LABEL, type DiagramKind, type DiagramModel } from '@/lib/architecture';
import { describeError } from '@/lib/errors';
import { trpc } from '@/lib/trpc/react';
import { DiagramSvg } from './diagram-svg';
import type { VersionRow } from './types';

const EMPTY: DiagramModel = { nodes: [], edges: [] };

export function DiffView({ documentId, versions, initial }: { documentId: string; versions: VersionRow[]; initial: { from: number; to: number } }) {
  const [pair, setPair] = useState(initial);
  const diff = trpc.architecture.documents.diff.useQuery({ id: documentId, ...pair });
  const before = trpc.architecture.documents.get.useQuery({ id: documentId, version: pair.from });
  const after = trpc.architecture.documents.get.useQuery({ id: documentId, version: pair.to });
  const nums = versions.map((v) => v.version).sort((a, b) => a - b);
  const pick = (k: 'from' | 'to') => (
    <label className="flex items-center gap-1 text-sm">{k === 'from' ? 'Before' : 'After'}
      <select value={pair[k]} onChange={(e) => setPair((p) => ({ ...p, [k]: Number(e.target.value) }))} aria-label={k === 'from' ? 'Before version' : 'After version'}>
        {nums.map((v) => <option key={v} value={v}>v{v} · {versions.find((x) => x.version === v)?.status.replace('_', ' ')}</option>)}
      </select>
    </label>
  );
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">{pick('from')}<span aria-hidden>→</span>{pick('to')}
        <button type="button" className="btn-ghost text-xs" onClick={() => setPair((p) => ({ from: p.to, to: p.from }))}>Swap</button>
      </div>
      {diff.isLoading || before.isLoading || after.isLoading ? <Skeleton lines={4} /> : diff.error ? <ErrorPanel error={describeError(diff.error)} context="architecture.documents.diff" /> : diff.data ? (
        <>
          <p className="text-sm" aria-live="polite">
            {diff.data.identical ? 'The two versions are identical.' : <>Diagrams +{diff.data.totals.diagrams.added} / −{diff.data.totals.diagrams.removed} / ~{diff.data.totals.diagrams.changed} · {diffSummary(diff.data.totals)}{diff.data.summaryChanged ? ' · summary changed' : ''}</>}
          </p>
          {diff.data.diagrams.filter((d) => d.status !== 'unchanged').map((d) => {
            const marks = diffMarks(d.diff);
            const b = (before.data?.diagrams.find((x) => x.key === d.key && x.kind === d.kind)?.model ?? EMPTY) as DiagramModel;
            const a = (after.data?.diagrams.find((x) => x.key === d.key && x.kind === d.kind)?.model ?? EMPTY) as DiagramModel;
            return (
              <section key={`${d.key}:${d.kind}:${d.status}`} aria-label={`Diff of ${d.title}`} className="space-y-2 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold">{d.title} <span className="muted font-normal">({KIND_LABEL[d.kind as DiagramKind] ?? d.kind} · {d.key})</span>
                  <Badge value={d.status} tone={d.status === 'added' ? 'ok' : d.status === 'removed' ? 'bad' : 'warn'} />{d.titleChanged ? <span className="muted text-xs">title changed</span> : null}</h3>
                <p className="muted text-xs">{diffSummary(d.counts)}</p>
                <div className="grid gap-3 xl:grid-cols-2">
                  <div><p className="eyebrow mb-1">Before · v{diff.data!.from}</p>{d.status === 'added' ? <p className="muted text-sm">Diagram did not exist.</p> : <DiagramSvg kind={d.kind as DiagramKind} model={b} marks={marks.before} label={`${d.title} before`} compact />}</div>
                  <div><p className="eyebrow mb-1">After · v{diff.data!.to}</p>{d.status === 'removed' ? <p className="muted text-sm">Diagram removed.</p> : <DiagramSvg kind={d.kind as DiagramKind} model={a} marks={marks.after} label={`${d.title} after`} compact />}</div>
                </div>
                <ChangeList diff={d.diff} />
              </section>
            );
          })}
        </>
      ) : null}
      {before.error || after.error ? <p role="alert" className="text-sm text-red-700 dark:text-red-300">{describeError(before.error ?? after.error).message}</p> : null}
    </div>
  );
}

function ChangeList({ diff }: { diff: { nodes: { added: Array<{ id: string; label?: string }>; removed: Array<{ id: string; label?: string }>; changed: Array<{ id: string; fields: string[] }> }; edges: { added: Array<{ id: string }>; removed: Array<{ id: string }>; changed: Array<{ id: string; fields: string[] }> } } }) {
  const rows = [
    ...diff.nodes.added.map((n) => ({ k: `na-${n.id}`, what: 'node', mark: '+', cls: 'text-emerald-700 dark:text-emerald-300', id: n.id, detail: n.label ?? '' })),
    ...diff.nodes.removed.map((n) => ({ k: `nr-${n.id}`, what: 'node', mark: '−', cls: 'text-red-700 dark:text-red-300', id: n.id, detail: n.label ?? '' })),
    ...diff.nodes.changed.map((n) => ({ k: `nc-${n.id}`, what: 'node', mark: '~', cls: 'text-amber-700 dark:text-amber-300', id: n.id, detail: n.fields.join(', ') })),
    ...diff.edges.added.map((e) => ({ k: `ea-${e.id}`, what: 'edge', mark: '+', cls: 'text-emerald-700 dark:text-emerald-300', id: e.id, detail: '' })),
    ...diff.edges.removed.map((e) => ({ k: `er-${e.id}`, what: 'edge', mark: '−', cls: 'text-red-700 dark:text-red-300', id: e.id, detail: '' })),
    ...diff.edges.changed.map((e) => ({ k: `ec-${e.id}`, what: 'edge', mark: '~', cls: 'text-amber-700 dark:text-amber-300', id: e.id, detail: e.fields.join(', ') })),
  ];
  if (!rows.length) return null;
  return (
    <details>
      <summary className="cursor-pointer text-sm">{rows.length} element change{rows.length === 1 ? '' : 's'}</summary>
      <ul className="mt-2 max-h-64 space-y-0.5 overflow-auto text-xs">{rows.map((r) => <li key={r.k}><span className={`${r.cls} font-semibold`}>{r.mark}</span> {r.what} <span className="mono break-all">{r.id}</span>{r.detail ? <span className="muted"> — {r.detail}</span> : null}</li>)}</ul>
    </details>
  );
}
