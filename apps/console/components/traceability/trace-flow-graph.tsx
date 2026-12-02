'use client';
/**
 * Read-only React Flow view of a laid-out FlowGraph (lib/impact.ts): impact of a change and design → code links.
 * Same card / edge styling as the work item lineage graph (components/work/lineage-graph-view.tsx); clicking a card
 * with a link opens it.
 */
import '@xyflow/react/dist/style.css';
import { Background, BackgroundVariant, Controls, Handle, Position, ReactFlow, ReactFlowProvider, type Edge, type Node, type NodeProps } from '@xyflow/react';
import { Boxes, Database, FileCode2, FlaskConical, Flag, GitPullRequest, Network, PenTool, Plug, Server, type LucideIcon } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { memo, useEffect, useMemo, useState } from 'react';
import { humanize } from '@/lib/format';
import { FLOW_NODE_KINDS, type FlowGraph, type FlowNodeKind, type LaidFlowNode } from '@/lib/impact';
import { statusTone, type Tone } from '@/lib/status';

export const FLOW_NW = 200; export const FLOW_NH = 58;

const KIND: Record<FlowNodeKind, { label: string; Icon: LucideIcon; chip: string }> = {
  work: { label: 'Work item', Icon: Flag, chip: 'bg-zinc-600 text-white' },
  design: { label: 'Design', Icon: PenTool, chip: 'bg-fuchsia-600 text-white' },
  code: { label: 'Code change', Icon: GitPullRequest, chip: 'bg-blue-600 text-white' },
  module: { label: 'Module', Icon: FileCode2, chip: 'bg-sky-600 text-white' },
  component: { label: 'Component', Icon: Boxes, chip: 'bg-emerald-600 text-white' },
  service: { label: 'Service', Icon: Server, chip: 'bg-teal-700 text-white' },
  endpoint: { label: 'API endpoint', Icon: Plug, chip: 'bg-indigo-600 text-white' },
  data: { label: 'Data', Icon: Database, chip: 'bg-amber-600 text-white' },
  test: { label: 'Test', Icon: FlaskConical, chip: 'bg-orange-500 text-white' },
  other: { label: 'Node', Icon: Network, chip: 'bg-zinc-400 text-white' },
};
const DOT: Record<Tone, string> = { ok: 'bg-emerald-500', bad: 'bg-red-500', warn: 'bg-amber-500', info: 'bg-blue-500', muted: 'bg-zinc-400' };

type CardData = { node: LaidFlowNode };
const Card = memo(function Card({ data }: NodeProps<Node<CardData>>) {
  const n = data.node; const k = KIND[n.kind];
  return (
    <div style={{ width: FLOW_NW, height: FLOW_NH }} title={n.subtitle ?? n.title}
      className={`flex flex-col justify-center gap-1 rounded-lg border border-zinc-200 bg-white px-2.5 py-1.5 text-left shadow-sm dark:border-zinc-700 dark:bg-zinc-900 ${n.href ? 'cursor-pointer hover:ring-2 hover:ring-brand-500/40' : ''}`}>
      <Handle type="target" position={Position.Left} className="!size-1.5 !min-h-0 !min-w-0 !border-0 !bg-zinc-300" isConnectable={false} />
      <div className="flex items-center gap-1.5 text-[10.5px] text-zinc-500 dark:text-zinc-400">
        <span className={`grid size-4 shrink-0 place-items-center rounded ${k.chip}`}><k.Icon className="size-2.5" strokeWidth={2.5} aria-hidden /></span>
        <span className="font-medium">{k.label}</span>
        {n.subtitle ? <span className="truncate font-mono">· {n.subtitle}</span> : null}
        {n.status ? <span className={`ml-auto size-2 shrink-0 rounded-full ${DOT[statusTone(n.status)]}`} title={humanize(n.status)} /> : null}
      </div>
      <p className="truncate text-[11.5px] leading-[15px] font-medium text-zinc-800 dark:text-zinc-100">{n.title}</p>
      <Handle type="source" position={Position.Right} className="!size-1.5 !min-h-0 !min-w-0 !border-0 !bg-zinc-300" isConnectable={false} />
    </div>
  );
});
const nodeTypes = { card: Card };

export function TraceFlowGraph({ graph, label, height = 360 }: { graph: FlowGraph; label: string; height?: number }) {
  return <ReactFlowProvider><Flow graph={graph} label={label} height={height} /></ReactFlowProvider>;
}

function Flow({ graph, label, height }: { graph: FlowGraph; label: string; height: number }) {
  const router = useRouter();
  const dark = useDarkMode();
  const nodes = useMemo<Node<CardData>[]>(() => graph.nodes.map((n) => ({ id: n.id, type: 'card', position: { x: n.x, y: n.y }, data: { node: n }, width: FLOW_NW, height: FLOW_NH, draggable: false, connectable: false })), [graph]);
  const edges = useMemo<Edge[]>(() => graph.edges.map((e) => ({
    id: e.id, source: e.from, target: e.to, label: e.label, labelStyle: { fontSize: 10 }, labelBgStyle: { fillOpacity: 0.8 },
    style: { strokeWidth: 1.25, opacity: 0.9, ...(e.dashed ? { strokeDasharray: '4 3' } : {}) },
  })), [graph]);
  const kinds = FLOW_NODE_KINDS.filter((k) => graph.counts[k]);
  return (
    <figure aria-label={label} className="overflow-hidden rounded-xl border border-line dark:border-line-dark">
      <div style={{ height }} className="bg-zinc-50 dark:bg-zinc-950/40">
        <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} colorMode={dark ? 'dark' : 'light'} fitView fitViewOptions={{ padding: 0.12 }}
          minZoom={0.1} maxZoom={2} nodesDraggable={false} nodesConnectable={false} proOptions={{ hideAttribution: true }}
          onNodeClick={(_, n) => { const href = (n.data as CardData).node.href; if (href) { if (/^https?:/.test(href)) window.open(href, '_blank', 'noopener'); else router.push(href); } }}>
          <Background variant={BackgroundVariant.Dots} gap={18} size={1} />
          <Controls showInteractive={false} position="bottom-left" />
        </ReactFlow>
      </div>
      <figcaption className="flex flex-wrap gap-x-3 gap-y-1 border-t border-line px-3 py-2 text-[11px] text-zinc-500 dark:border-line-dark dark:text-zinc-400">
        {kinds.map((k) => { const m = KIND[k]; return <span key={k} className="inline-flex items-center gap-1"><span className={`grid size-3.5 place-items-center rounded ${m.chip}`}><m.Icon className="size-2" strokeWidth={2.5} aria-hidden /></span>{m.label} {graph.counts[k]}</span>; })}
        {graph.truncated ? <span>· {graph.truncated} more not drawn</span> : null}
        <span className="ml-auto">dashed = weaker link (not in graph / same story)</span>
      </figcaption>
    </figure>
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
