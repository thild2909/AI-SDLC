/** Plan DAG as inline SVG with per-node status (server-safe). */
import { buildPlanGraph, fitLabel, type PlanNodeLike, type PlanNodeStatus } from '@/lib/dag';
import { humanize } from '@/lib/format';
import { TONE_GLYPH, TONE_SVG, statusTone } from '@/lib/status';

const NW = 184; const NH = 54;

export function DagView({ nodes, edges, nodeStatus, linkTasks = true }: {
  nodes: readonly PlanNodeLike[]; edges: readonly { from: string; to: string; kind?: string }[]; nodeStatus: Record<string, PlanNodeStatus | undefined>; linkTasks?: boolean;
}) {
  const g = buildPlanGraph(nodes, edges, nodeStatus, { nodeWidth: NW, nodeHeight: NH, gapX: 56, gapY: 16 });
  return (
    <figure>
      {g.cycle.length ? <p role="alert" className="mb-2 text-sm text-red-700 dark:text-red-300">Cycle detected among: {g.cycle.join(', ')}. The plan has a loop.</p> : null}
      {g.missingDeps.length ? <p role="alert" className="mb-2 text-sm text-amber-800 dark:text-amber-300">Unknown dependencies: {g.missingDeps.map((m) => `${m.node}→${m.dep}`).join(', ')}</p> : null}
      <div className="overflow-x-auto" role="region" aria-label="Plan graph (scrollable)" tabIndex={0}>
        <svg width={g.width} height={g.height} viewBox={`0 0 ${g.width} ${g.height}`} role="img" aria-label={`Plan graph with ${g.nodes.length} nodes and ${g.edges.length} dependencies`}>
          <defs>
            <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M0,0 L10,5 L0,10 z" className="fill-zinc-400 dark:fill-zinc-500" />
            </marker>
          </defs>
          {g.edges.map((e) => (
            <path key={`${e.from}->${e.to}`} d={e.path} fill="none" markerEnd="url(#arrow)" strokeWidth={1.5}
              strokeDasharray={e.kind === 'conditional' ? '5 3' : e.kind === 'fan_out' ? '2 2' : undefined} className="stroke-zinc-400 dark:stroke-zinc-500" />
          ))}
          {g.nodes.map((n) => {
            const tone = statusTone(n.status);
            const c = TONE_SVG[tone];
            const body = (
              <g>
                <title>{`${n.title} · ${n.status} / ${n.verificationStatus}${n.role ? ` · ${n.role}` : ''}${n.sideEffectClass ? ` · ${n.sideEffectClass}` : ''}${n.description ? `\n\n${n.description}` : ''}`}</title>
                <rect x={n.x} y={n.y} width={NW} height={NH} rx={8} strokeWidth={1.5} className={`${c.fill} ${c.stroke}`} />
                <text x={n.x + 10} y={n.y + 20} className={`${c.text} text-[12px] font-semibold`}>{fitLabel(n.title, 24)}</text>
                <text x={n.x + 10} y={n.y + 39} className={`${c.text} text-[10px]`}>{TONE_GLYPH[tone]} {humanize(n.status)} · {n.role ?? n.kind}{n.sideEffectClass ? ` · ${n.sideEffectClass}` : ''}</text>
              </g>
            );
            return linkTasks && n.taskId ? <a key={n.id} href={`/tasks/${encodeURIComponent(n.taskId)}`} aria-label={`Task ${n.title}, ${n.status}`}>{body}</a> : <g key={n.id}>{body}</g>;
          })}
        </svg>
      </div>
      <figcaption className="muted mt-2 text-xs">
        {Object.entries(g.counts).map(([s, c]) => `${humanize(s)}: ${c}`).join(' · ')} · dashed = conditional edge
      </figcaption>
    </figure>
  );
}
