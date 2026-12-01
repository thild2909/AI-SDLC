'use client';
/**
 * SVG renderer for the typed diagram model (no Mermaid runtime: the console draws the JSON model itself). Model text is
 * untrusted: it is only ever rendered as SVG text nodes (React escapes it), never as HTML or Mermaid.
 * Nodes are focusable buttons (Enter/Space selects) so the side panel is keyboard reachable.
 */
import { useId, type KeyboardEvent } from 'react';
import { fitText, KIND_LABEL, layoutDiagram, MARK_CLASS, nodeStyle, type DiagramKind, type DiagramModel, type LayoutOptions } from '@/lib/architecture';

export function DiagramSvg({ kind, model, marks, selected, highlight, onSelect, label, compact = false }: {
  kind: DiagramKind; model: DiagramModel; marks?: LayoutOptions['marks']; selected?: string | null; highlight?: readonly string[];
  onSelect?: (nodeId: string) => void; label?: string; compact?: boolean;
}) {
  const uid = useId().replace(/:/g, '');
  const l = layoutDiagram(kind, model, { ...(marks ? { marks } : {}), ...(compact ? { maxPerColumn: 8 } : {}) });
  const hl = new Set(highlight ?? []);
  const key = (id: string) => (e: KeyboardEvent<SVGGElement>) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect?.(id); } };
  if (!model.nodes.length) return <p className="muted rounded-md border border-dashed border-zinc-300 p-4 text-center text-sm dark:border-zinc-700">This diagram has no elements.</p>;
  return (
    <figure className="min-w-0">
      {l.truncated ? <p role="status" className="mb-2 text-xs text-amber-800 dark:text-amber-300">{l.truncated} more elements are not drawn (very large model) — they are listed in the side panel search.</p> : null}
      <div className="max-h-[70vh] overflow-auto rounded-lg border border-zinc-200 bg-zinc-50/60 dark:border-zinc-800 dark:bg-zinc-950/40" role="region" aria-label={`${label ?? KIND_LABEL[kind]} (scrollable)`} tabIndex={0}>
        <svg width={l.width} height={l.height} viewBox={`0 0 ${l.width} ${l.height}`} role="group" aria-label={`${label ?? KIND_LABEL[kind]}: ${l.nodes.length} elements, ${l.edges.length} relations`} className="text-[11px]">
          <defs>
            {(['unchanged', 'added', 'removed', 'changed'] as const).map((m) => (
              <marker key={m} id={`${uid}-arrow-${m}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M0,0 L10,5 L0,10 z" className={MARK_CLASS[m].arrow} />
              </marker>
            ))}
          </defs>
          {l.lifelines.map((ln) => <line key={`ll-${ln.id}`} x1={ln.x} x2={ln.x} y1={ln.y1} y2={ln.y2} strokeDasharray="4 4" className="stroke-zinc-300 dark:stroke-zinc-700" />)}
          {l.edges.map((e) => {
            const c = MARK_CLASS[e.mark];
            return (
              <g key={e.id}>
                <title>{`${e.from} → ${e.to}${e.label ? `: ${e.label}` : ''}${c.label ? ` (${c.label})` : ''}`}</title>
                <path d={e.path} fill="none" strokeWidth={e.mark === 'unchanged' ? 1.3 : 2.2} strokeDasharray={e.dashed || e.mark === 'removed' ? '5 3' : undefined} markerEnd={`url(#${uid}-arrow-${e.mark})`} className={c.edge} />
                {e.label ? <text x={e.labelX} y={e.labelY} textAnchor="middle" className={`${c.text} text-[10px]`} paintOrder="stroke" stroke="white" strokeWidth={3} strokeLinejoin="round">{`${c.glyph}${fitText(e.label, kind === 'sequence' ? 40 : 28)}`}</text> : null}
              </g>
            );
          })}
          {l.nodes.map((n) => {
            const c = MARK_CLASS[n.mark]; const st = nodeStyle(n.node); const isSel = selected === n.id; const isHl = hl.has(n.id);
            const chars = Math.floor(n.w / 7);
            return (
              <g key={n.id} role="button" tabIndex={onSelect ? 0 : -1} aria-pressed={isSel} aria-label={`${n.node.label} (${st.badge})${c.label ? `, ${c.label}` : ''}`}
                onClick={() => onSelect?.(n.id)} onKeyDown={key(n.id)} className={onSelect ? 'cursor-pointer outline-none [&:focus-visible>rect]:stroke-[3px]' : ''}>
                <title>{`${n.node.label} — ${n.node.type}${n.node.technology ? ` · ${n.node.technology}` : ''}${n.node.description ? `\n${n.node.description}` : ''}`}</title>
                <rect x={n.x} y={n.y} width={n.w} height={n.h} rx={st.rx} strokeWidth={isSel ? 3 : isHl ? 2.5 : 1.4} strokeDasharray={st.dashed ? '5 3' : undefined}
                  className={`${c.fill} ${isSel ? 'stroke-indigo-600 dark:stroke-indigo-400' : isHl ? 'stroke-pink-500' : c.stroke}`} />
                <text x={n.x + 10} y={n.y + 18} className={`${c.text} text-[12px] font-semibold`}>{`${c.glyph ? `${c.glyph} ` : ''}${fitText(n.node.label, chars - 2)}`}</text>
                {kind === 'sequence' ? null : <text x={n.x + n.w - 8} y={n.y + 18} textAnchor="end" className="fill-zinc-500 text-[9px] uppercase">{fitText(st.badge, 14)}</text>}
                {n.lines.map((line, i) => <text key={i} x={n.x + 10} y={n.y + 34 + i * 14} className={`${c.text} font-mono text-[10px] opacity-80`}>{fitText(line, chars)}</text>)}
              </g>
            );
          })}
        </svg>
      </div>
      {marks ? (
        <figcaption className="muted mt-2 flex flex-wrap gap-3 text-xs">
          <span><span className="text-emerald-700 dark:text-emerald-300">+ added</span> (green)</span><span><span className="text-red-700 dark:text-red-300">− removed</span> (red, dashed)</span><span><span className="text-amber-700 dark:text-amber-300">~ changed</span> (amber)</span>
        </figcaption>
      ) : null}
    </figure>
  );
}
