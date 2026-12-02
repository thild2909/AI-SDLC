'use client';
/**
 * Interactive work item lineage graph (React Flow): pan/zoom, minimap, legend that toggles node kinds, and a detail
 * panel with links to the existing pages. Data comes from queries the console already has and is composed by the
 * pure `buildLineageGraph` (lib/lineage-graph.ts). Polls while the work item is not terminal.
 */
import '@xyflow/react/dist/style.css';
import {
  Background, BackgroundVariant, Controls, Handle, MiniMap, Position, ReactFlow, ReactFlowProvider, useReactFlow,
  type Edge, type Node, type NodeProps,
} from '@xyflow/react';
import { Bot, ExternalLink, FileCheck2, Flag, Hand, ListChecks, Rocket, X, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { memo, useEffect, useMemo, useState } from 'react';
import { ErrorPanel } from '@/components/ui';
import { describeError } from '@/lib/errors';
import { humanize } from '@/lib/format';
import {
  buildLineageGraph, LINEAGE_EDGE_KINDS, LINEAGE_NODE_KINDS,
  type LaidLineageNode, type LineageEdgeKind, type LineageNodeKind,
} from '@/lib/lineage-graph';
import { statusTone, type Tone } from '@/lib/status';
import { TERMINAL } from '@/lib/timeline';
import { trpc } from '@/lib/trpc/react';

const NW = 224; const NH = 66;

const KIND: Record<LineageNodeKind, { label: string; Icon: LucideIcon; chip: string; color: string }> = {
  work: { label: 'Work item', Icon: Flag, chip: 'bg-zinc-600 text-white', color: '#52525b' },
  ac: { label: 'Acceptance', Icon: ListChecks, chip: 'bg-emerald-600 text-white', color: '#059669' },
  task: { label: 'Task', Icon: Bot, chip: 'bg-blue-600 text-white', color: '#2563eb' },
  evidence: { label: 'Evidence', Icon: FileCheck2, chip: 'bg-orange-500 text-white', color: '#f97316' },
  approval: { label: 'Approval', Icon: Hand, chip: 'bg-violet-600 text-white', color: '#7c3aed' },
  release: { label: 'Release', Icon: Rocket, chip: 'bg-teal-600 text-white', color: '#0d9488' },
};
const EDGE: Record<LineageEdgeKind, { label: string; color: string; dashed?: boolean }> = {
  specifies: { label: 'specifies', color: '#10b981' },
  implements: { label: 'implemented by', color: '#3b82f6' },
  depends: { label: 'depends on', color: '#71717a' },
  plans: { label: 'planned', color: '#a1a1aa', dashed: true },
  produced: { label: 'produced', color: '#f97316' },
  approves: { label: 'approval', color: '#8b5cf6' },
  ships: { label: 'shipped in', color: '#14b8a6' },
};
const DOT: Record<Tone, string> = { ok: 'bg-emerald-500', bad: 'bg-red-500', warn: 'bg-amber-500', info: 'bg-blue-500', muted: 'bg-zinc-400' };

type CardData = { node: LaidLineageNode; selected: boolean };

const Card = memo(function Card({ data }: NodeProps<Node<CardData>>) {
  const n = data.node; const k = KIND[n.kind];
  const warn = n.kind === 'ac' && n.detail.unexamined;
  return (
    <div style={{ width: NW, height: NH }}
      className={`flex flex-col justify-center gap-1 rounded-lg border bg-white px-2.5 py-1.5 text-left shadow-sm transition-shadow dark:bg-zinc-900 ${
        data.selected ? 'ring-2 ring-brand-500' : ''} ${warn ? 'border-amber-400 dark:border-amber-500' : 'border-zinc-200 dark:border-zinc-700'}`}>
      <Handle type="target" position={Position.Left} className="!size-1.5 !min-h-0 !min-w-0 !border-0 !bg-zinc-300" isConnectable={false} />
      <div className="flex items-center gap-1.5 text-[10.5px] text-zinc-500 dark:text-zinc-400">
        <span className={`grid size-4 shrink-0 place-items-center rounded ${k.chip}`}><k.Icon className="size-2.5" strokeWidth={2.5} aria-hidden /></span>
        <span className="font-medium">{k.label}</span>
        {n.subtitle ? <span className="truncate font-mono">· {n.subtitle}</span> : null}
        {n.status ? <span className={`ml-auto size-2 shrink-0 rounded-full ${warn ? DOT.warn : DOT[statusTone(n.status)]}`} title={humanize(n.status)} /> : null}
      </div>
      <p className="line-clamp-2 text-[11.5px] leading-[15px] font-medium text-zinc-800 dark:text-zinc-100" title={n.title}>{n.title}</p>
      <Handle type="source" position={Position.Right} className="!size-1.5 !min-h-0 !min-w-0 !border-0 !bg-zinc-300" isConnectable={false} />
    </div>
  );
});
const nodeTypes = { card: Card };

export function LineageGraphView({ workItemId }: { workItemId: string }) {
  return <ReactFlowProvider><Graph workItemId={workItemId} /></ReactFlowProvider>;
}

function Graph({ workItemId }: { workItemId: string }) {
  const wi = trpc.workItems.get.useQuery({ id: workItemId }, { refetchInterval: (q) => (q.state.data && TERMINAL.has(q.state.data.status) ? false : 5000) });
  const live = !!wi.data && !TERMINAL.has(wi.data.status);
  const poll = { refetchInterval: live ? 5000 : false, refetchIntervalInBackground: false } as const;
  const specRef = wi.data?.spec ? { specId: wi.data.spec.specId, version: wi.data.spec.currentVersion } : null;
  const spec = trpc.specs.version.useQuery(specRef ?? { specId: '', version: 1 }, { enabled: !!specRef, ...poll });
  const plan = trpc.plans.get.useQuery({ id: wi.data?.planId ?? '' }, { enabled: !!wi.data?.planId, ...poll });
  const trace = trpc.workItems.traceability.useQuery({ id: workItemId }, poll);

  const [hidden, setHidden] = useState<Set<LineageNodeKind>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const dark = useDarkMode();

  const graph = useMemo(() => wi.data ? buildLineageGraph({
    workItem: wi.data,
    acceptanceCriteria: spec.data?.body.acceptanceCriteria ?? null,
    plan: plan.data ? { nodes: plan.data.descriptor.nodes, edges: plan.data.descriptor.edges, nodeStatus: plan.data.nodeStatus } : null,
    traceability: trace.data?.rows ?? null,
  }, { hidden, layout: { nodeWidth: NW, nodeHeight: NH, gapX: 76, gapY: 18, pad: 24 } }) : null, [wi.data, spec.data, plan.data, trace.data, hidden]);

  const nodes = useMemo<Node<CardData>[]>(() => (graph?.nodes ?? []).map((n) => ({
    id: n.id, type: 'card', position: { x: n.x, y: n.y }, data: { node: n, selected: n.id === selected },
    width: NW, height: NH, draggable: false, connectable: false,
  })), [graph, selected]);
  const edges = useMemo<Edge[]>(() => (graph?.edges ?? []).map((e) => {
    const s = EDGE[e.kind];
    const hot = selected && (e.from === selected || e.to === selected);
    return { id: e.id, source: e.from, target: e.to, type: 'default', style: { stroke: s.color, strokeWidth: hot ? 2.25 : 1.25, opacity: selected && !hot ? 0.25 : 0.9, ...(s.dashed ? { strokeDasharray: '4 3' } : {}) } };
  }), [graph, selected]);

  const picked = graph?.nodes.find((n) => n.id === selected) ?? null;
  const errors = [
    wi.error ? { e: wi.error, c: 'workItems.get' } : null,
    spec.error ? { e: spec.error, c: 'specs.version' } : null,
    plan.error ? { e: plan.error, c: 'plans.get' } : null,
    trace.error ? { e: trace.error, c: 'workItems.traceability' } : null,
  ].filter((x) => !!x);

  return (
    <div className="relative flex min-h-0 flex-1">
      <div className="relative min-w-0 flex-1 bg-zinc-50 dark:bg-zinc-950/40">
        {errors.length ? (
          <div className="absolute inset-x-4 bottom-4 z-10 max-w-xl space-y-2">{errors.map((x) => <ErrorPanel key={x.c} error={describeError(x.e)} context={x.c} />)}</div>
        ) : null}
        {!graph ? (
          <p className="muted grid h-full place-items-center text-sm">{wi.isLoading ? 'Loading graph…' : 'Graph unavailable.'}</p>
        ) : (
          <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} colorMode={dark ? 'dark' : 'light'}
            fitView fitViewOptions={{ padding: 0.15 }} minZoom={0.1} maxZoom={2}
            nodesDraggable={false} nodesConnectable={false} elementsSelectable proOptions={{ hideAttribution: true }}
            onNodeClick={(_, n) => setSelected((s) => (s === n.id ? null : n.id))} onPaneClick={() => setSelected(null)}>
            <Background variant={BackgroundVariant.Dots} gap={18} size={1} />
            <Controls showInteractive={false} position="bottom-left" />
            <MiniMap pannable zoomable position="bottom-right" nodeColor={(n) => KIND[(n.data as CardData).node.kind].color} nodeBorderRadius={4} />
            <FitOnFirstData count={graph.nodes.length} />
          </ReactFlow>
        )}
        {graph ? <Legend counts={graph.counts} hidden={hidden} onToggle={(k) => setHidden((h) => { const n = new Set(h); if (n.has(k)) n.delete(k); else n.add(k); return n; })} cycle={graph.cycle} live={live} /> : null}
      </div>
      {picked ? <DetailPanel node={picked} workItemId={workItemId} onClose={() => setSelected(null)} /> : null}
    </div>
  );
}

/** Re-fit when the set of visible nodes changes (async parts arriving, legend toggles); polling alone keeps the view. */
function FitOnFirstData({ count }: { count: number }) {
  const rf = useReactFlow();
  useEffect(() => {
    const id = requestAnimationFrame(() => void rf.fitView({ padding: 0.15, duration: 200 }));
    return () => cancelAnimationFrame(id);
  }, [count, rf]);
  return null;
}

function Legend({ counts, hidden, onToggle, cycle, live }: { counts: Record<LineageNodeKind, number>; hidden: Set<LineageNodeKind>; onToggle: (k: LineageNodeKind) => void; cycle: string[]; live: boolean }) {
  return (
    <div className="absolute top-4 left-4 z-10 max-w-[calc(100%-2rem)] rounded-xl border border-zinc-200 bg-white/95 p-3 shadow-sm backdrop-blur dark:border-zinc-700 dark:bg-zinc-900/95">
      <div className="flex flex-wrap items-center gap-1.5">
        {LINEAGE_NODE_KINDS.map((k) => {
          const m = KIND[k]; const off = hidden.has(k) && k !== 'work';
          return (
            <button key={k} type="button" disabled={k === 'work'} aria-pressed={!off} onClick={() => onToggle(k)}
              title={k === 'work' ? 'Root, always shown' : off ? `Show ${m.label}` : `Hide ${m.label}`}
              className={`inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs transition-opacity hover:bg-zinc-100 disabled:cursor-default dark:hover:bg-zinc-800 ${off ? 'opacity-40' : ''}`}>
              <span className={`grid size-4 place-items-center rounded ${m.chip}`}><m.Icon className="size-2.5" strokeWidth={2.5} aria-hidden /></span>
              {m.label}<span className="tabular-nums text-zinc-500">{counts[k]}</span>
            </button>
          );
        })}
        {live ? <span className="ml-1 inline-flex items-center gap-1 text-[11px] text-emerald-700 dark:text-emerald-400"><span className="size-1.5 animate-pulse rounded-full bg-emerald-500" />live</span> : null}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 px-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
        {LINEAGE_EDGE_KINDS.map((k) => (
          <span key={k} className="inline-flex items-center gap-1.5">
            <svg width="16" height="4" aria-hidden><line x1="0" y1="2" x2="16" y2="2" stroke={EDGE[k].color} strokeWidth="2" strokeDasharray={EDGE[k].dashed ? '4 3' : undefined} /></svg>
            {EDGE[k].label}
          </span>
        ))}
      </div>
      {cycle.length ? <p role="alert" className="mt-2 px-1.5 text-xs text-red-700 dark:text-red-300">Cycle detected among: {cycle.join(', ')}</p> : null}
    </div>
  );
}

function DetailPanel({ node: n, workItemId, onClose }: { node: LaidLineageNode; workItemId: string; onClose: () => void }) {
  const k = KIND[n.kind]; const d = n.detail;
  const wi = `/work/${encodeURIComponent(workItemId)}`;
  const links: { href: string; label: string }[] = [];
  if (n.kind === 'work') links.push({ href: wi, label: 'Open work item' });
  if (n.kind === 'ac') links.push({ href: `${wi}?tab=spec`, label: 'Open specification' }, { href: `/evidence?workItemId=${encodeURIComponent(workItemId)}`, label: 'Traceability matrix' });
  if (n.kind === 'task' && d.taskId) links.push({ href: `/tasks/${encodeURIComponent(d.taskId)}`, label: 'Open task' }, { href: `/evidence/${encodeURIComponent(d.taskId)}`, label: 'Evidence bundle' });
  if (n.kind === 'task' && !d.taskId) links.push({ href: `${wi}?tab=plan`, label: 'Open plan' });
  if (n.kind === 'evidence' && d.evidenceId) links.push({ href: `/evidence/record/${encodeURIComponent(d.evidenceId)}`, label: 'Open evidence record' });
  if (n.kind === 'approval') links.push({ href: '/inbox?kind=approval', label: 'Open approvals inbox' });
  if (n.kind === 'release' && d.releaseId) links.push({ href: `/deployments/releases/${encodeURIComponent(d.releaseId)}`, label: 'Open release' });

  const facts: [string, string | null | undefined][] = [
    ['Status', n.status ? humanize(n.status) : null],
    ['Verification', d.verificationStatus ? humanize(d.verificationStatus) : null],
    ['Role', d.role],
    ['Side effect', d.sideEffectClass],
    ['Plan node', d.nodeId],
    ['Task', d.taskId],
    ['AC', d.acId],
    ['Proves', d.proves?.join(', ')],
    ['Commits', d.commits?.length ? d.commits.map((c) => c.slice(0, 10)).join(', ') : null],
    ['Tests', d.tests?.join(', ')],
  ];
  return (
    <aside aria-label="Node details" className="flex w-[320px] shrink-0 flex-col border-l border-line bg-canvas dark:border-line-dark dark:bg-canvas-dark">
      <div className="flex items-start gap-2 border-b border-line px-4 py-3 dark:border-line-dark">
        <span className={`mt-0.5 grid size-6 shrink-0 place-items-center rounded-md ${k.chip}`}><k.Icon className="size-3.5" aria-hidden /></span>
        <div className="min-w-0 flex-1">
          <p className="text-xs text-zinc-500 dark:text-zinc-400">{k.label}</p>
          <h2 className="text-sm leading-snug font-semibold break-words">{n.title}</h2>
        </div>
        <button type="button" onClick={onClose} className="btn-ghost !p-1" aria-label="Close details"><X className="size-4" aria-hidden /></button>
      </div>
      <div className="scroll-thin flex-1 space-y-4 overflow-y-auto px-4 py-3 text-sm">
        {n.kind === 'ac' && d.unexamined ? <p className="rounded-md bg-amber-50 px-2.5 py-1.5 text-xs text-amber-900 dark:bg-amber-950/60 dark:text-amber-300">No evidence proves this criterion yet.</p> : null}
        <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5">
          {facts.filter(([, v]) => v).map(([label, v]) => (
            <div key={label} className="contents"><dt className="muted text-xs leading-5">{label}</dt><dd className="font-mono text-xs leading-5 break-all">{v}</dd></div>
          ))}
        </dl>
        {links.length ? (
          <ul className="space-y-1">
            {links.map((l) => (
              <li key={l.href}><Link href={l.href} className="inline-flex items-center gap-1.5 text-sm">{l.label}<ExternalLink className="size-3.5" aria-hidden /></Link></li>
            ))}
          </ul>
        ) : null}
      </div>
    </aside>
  );
}

function useDarkMode() {
  const [dark, setDark] = useState(false);
  useEffect(() => {
    const el = document.documentElement;
    const sync = () => setDark(el.classList.contains('dark'));
    sync();
    const mo = new MutationObserver(sync);
    mo.observe(el, { attributes: true, attributeFilter: ['class'] });
    return () => mo.disconnect();
  }, []);
  return dark;
}
