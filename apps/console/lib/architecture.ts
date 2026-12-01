/**
 * Architecture view-models (pure, deterministic; no React). The console renders the typed diagram model itself as SVG
 * (no Mermaid runtime in the bundle): graph kinds use a layered layout (lib/dag.ts layering + variable node heights +
 * column wrapping for very wide layers), sequence diagrams use lifelines. Diff overlays come from the platform's
 * server-side diff (`architecture.documents.diff`): added = green, removed = red, changed = amber.
 */
import { layoutDag } from './dag';

export type DiagramKind = 'c4_context' | 'c4_container' | 'c4_component' | 'sequence' | 'dataflow' | 'erd' | 'api' | 'deployment';
export interface ModelNode { id: string; label: string; type: string; technology?: string; description?: string; group?: string; attributes: Record<string, unknown>; tags: string[] }
export interface ModelEdge { id: string; from: string; to: string; label?: string; type?: string; order?: number; attributes: Record<string, unknown> }
export interface DiagramModel { nodes: ModelNode[]; edges: ModelEdge[]; attributes?: Record<string, unknown> }

export const KIND_LABEL: Readonly<Record<DiagramKind, string>> = {
  c4_context: 'C4 · Context', c4_container: 'C4 · Container', c4_component: 'C4 · Component', sequence: 'Sequence', dataflow: 'Data flow', erd: 'ERD', api: 'API', deployment: 'Deployment',
};

export type Mark = 'added' | 'removed' | 'changed' | 'unchanged';
export interface LaidOutNode { id: string; x: number; y: number; w: number; h: number; node: ModelNode; lines: string[]; mark: Mark }
export interface LaidOutEdge { id: string; from: string; to: string; path: string; labelX: number; labelY: number; label: string; edge: ModelEdge; mark: Mark; dashed: boolean }
export interface DiagramLayout { kind: DiagramKind; width: number; height: number; nodes: LaidOutNode[]; edges: LaidOutEdge[]; lifelines: Array<{ id: string; x: number; y1: number; y2: number }>; truncated: number }

export interface LayoutOptions { nodeWidth?: number; gapX?: number; gapY?: number; pad?: number; maxPerColumn?: number; maxNodes?: number; marks?: { nodes?: Record<string, Mark>; edges?: Record<string, Mark> } }

const LINE = 14;
const fit = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, Math.max(1, n - 1))}…`);

interface Column { name?: unknown; type?: unknown; pk?: unknown }
interface Rpc { name?: unknown }
interface Field { name?: unknown; type?: unknown }

/** Text lines drawn inside a node box (beyond the title): columns, rpcs, fields, technology. */
export function nodeLines(n: ModelNode, kind: DiagramKind, max = 8): string[] {
  const more = (all: string[]) => (all.length > max ? [...all.slice(0, max - 1), `… +${all.length - max + 1} more`] : all);
  if (kind === 'erd' && Array.isArray(n.attributes.columns)) return more((n.attributes.columns as Column[]).map((c) => `${c.pk === true ? 'PK ' : ''}${String(c.name ?? '?')} ${String(c.type ?? '')}`.trim()));
  if (kind === 'api' && Array.isArray(n.attributes.rpcs)) return more((n.attributes.rpcs as Rpc[]).map((r) => `${String(r.name ?? '?')}()`));
  if (kind === 'api' && Array.isArray(n.attributes.fields)) return more((n.attributes.fields as Field[]).map((f) => `${String(f.name ?? '?')}: ${String(f.type ?? '').split('.').pop()}`));
  return n.technology ? [`[${n.technology}]`] : [];
}

const nodeHeight = (lines: string[]) => 30 + Math.max(1, lines.length) * LINE;

function sequenceLayout(model: DiagramModel, o: Required<Pick<LayoutOptions, 'pad'>> & LayoutOptions): DiagramLayout {
  const colW = Math.max(150, o.nodeWidth ?? 150); const gap = 40; const top = o.pad; const headH = 40;
  const xs = new Map<string, number>();
  const nodes: LaidOutNode[] = model.nodes.map((n, i) => {
    const x = o.pad + i * (colW + gap);
    xs.set(n.id, x + colW / 2);
    return { id: n.id, x, y: top, w: colW, h: headH, node: n, lines: [], mark: o.marks?.nodes?.[n.id] ?? 'unchanged' };
  });
  const msgs = [...model.edges].filter((e) => xs.has(e.from) && xs.has(e.to))
    .sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id));
  const rowH = 40; const firstY = top + headH + 30;
  const edges: LaidOutEdge[] = msgs.map((e, i) => {
    const y = firstY + i * rowH; const x1 = xs.get(e.from)!; const x2 = xs.get(e.to)!;
    const path = x1 === x2 ? `M${x1},${y} h40 v16 h-40` : `M${x1},${y} L${x2},${y}`;
    return { id: e.id, from: e.from, to: e.to, path, labelX: x1 === x2 ? x1 + 46 : (x1 + x2) / 2, labelY: y - 6, label: `${i + 1}. ${e.label ?? e.type ?? ''}`.trim(), edge: e, mark: o.marks?.edges?.[e.id] ?? 'unchanged', dashed: e.type === 'reply' || e.type === 'async' };
  });
  const bottom = firstY + Math.max(1, msgs.length) * rowH;
  const width = o.pad * 2 + Math.max(1, nodes.length) * colW + Math.max(0, nodes.length - 1) * gap;
  return { kind: 'sequence', width, height: bottom + o.pad, nodes, edges, lifelines: nodes.map((n) => ({ id: n.id, x: n.x + n.w / 2, y1: n.y + n.h, y2: bottom })), truncated: 0 };
}

/** Lays out any diagram kind. Unknown edge endpoints are skipped (the platform already rejects them). */
export function layoutDiagram(kind: DiagramKind, model: DiagramModel, opts: LayoutOptions = {}): DiagramLayout {
  const o = { pad: 16, ...opts };
  if (kind === 'sequence') return sequenceLayout(model, o);
  const nw = o.nodeWidth ?? (kind === 'erd' || kind === 'api' ? 220 : 190); const gx = o.gapX ?? 70; const gy = o.gapY ?? 22;
  const maxPer = Math.max(1, o.maxPerColumn ?? 10); const maxNodes = o.maxNodes ?? 400;
  const nodes = model.nodes.slice(0, maxNodes);
  const truncated = model.nodes.length - nodes.length;
  const ids = new Set(nodes.map((n) => n.id));
  const edgesIn = model.edges.filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to);
  // ERD foreign keys point child → parent: lay parents out first (left)
  const flow = (e: ModelEdge) => (kind === 'erd' ? { from: e.to, to: e.from } : { from: e.from, to: e.to });
  const dag = layoutDag(nodes.map((n) => ({ id: n.id })), edgesIn.map(flow));
  const byLayer = new Map<number, string[]>();
  for (const n of dag.nodes) byLayer.set(n.layer, [...(byLayer.get(n.layer) ?? []), n.id]);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const laid = new Map<string, LaidOutNode>();
  let x = o.pad; let maxY = o.pad;
  for (const layer of [...byLayer.keys()].sort((a, b) => a - b)) {
    const ids0 = byLayer.get(layer)!;
    for (let c = 0; c < ids0.length; c += maxPer) {
      let y = o.pad;
      for (const id of ids0.slice(c, c + maxPer)) {
        const n = byId.get(id)!; const lines = nodeLines(n, kind);
        const h = nodeHeight(lines);
        laid.set(id, { id, x, y, w: nw, h, node: n, lines, mark: o.marks?.nodes?.[id] ?? 'unchanged' });
        y += h + gy;
      }
      maxY = Math.max(maxY, y - gy);
      x += nw + gx;
    }
  }
  const width = Math.max(x - gx + o.pad, nw + o.pad * 2);
  const edges: LaidOutEdge[] = edgesIn.map((e) => {
    const a = laid.get(e.from)!; const b = laid.get(e.to)!;
    const forward = a.x < b.x; const back = a.x > b.x;
    const x1 = forward ? a.x + a.w : back ? a.x : a.x + a.w; const x2 = forward ? b.x : back ? b.x + b.w : b.x + b.w;
    const y1 = a.y + a.h / 2; const y2 = b.y + b.h / 2;
    const cx = forward || back ? (x1 + x2) / 2 : x1 + gx / 2; // same column: loop out to the right
    const path = `M${x1},${y1} C${cx},${y1} ${cx},${y2} ${x2},${y2}`;
    return { id: e.id, from: e.from, to: e.to, path, labelX: cx, labelY: (y1 + y2) / 2 - 4, label: e.label ?? '', edge: e, mark: o.marks?.edges?.[e.id] ?? 'unchanged', dashed: e.type === 'async' || e.type === 'field' };
  });
  return { kind, width, height: maxY + o.pad, nodes: [...laid.values()], edges, lifelines: [], truncated };
}

// ------------------------------------------------------------------ diff overlays
export interface ElementDiffLike<T> { added: T[]; removed: T[]; changed: Array<{ id: string; fields: string[] }> }
export interface ModelDiffLike { nodes: ElementDiffLike<{ id: string }>; edges: ElementDiffLike<{ id: string }> }

/** Marks for the "before" picture (removed red, changed amber) and the "after" picture (added green, changed amber). */
export function diffMarks(diff: ModelDiffLike): { before: NonNullable<LayoutOptions['marks']>; after: NonNullable<LayoutOptions['marks']> } {
  const m = (xs: Array<{ id: string }>, mark: Mark) => Object.fromEntries(xs.map((x) => [x.id, mark] as const));
  return {
    before: { nodes: { ...m(diff.nodes.changed, 'changed'), ...m(diff.nodes.removed, 'removed') }, edges: { ...m(diff.edges.changed, 'changed'), ...m(diff.edges.removed, 'removed') } },
    after: { nodes: { ...m(diff.nodes.changed, 'changed'), ...m(diff.nodes.added, 'added') }, edges: { ...m(diff.edges.changed, 'changed'), ...m(diff.edges.added, 'added') } },
  };
}

export const MARK_CLASS: Readonly<Record<Mark, { fill: string; stroke: string; text: string; edge: string; arrow: string; glyph: string; label: string }>> = {
  added: { fill: 'fill-emerald-100 dark:fill-emerald-950', stroke: 'stroke-emerald-600 dark:stroke-emerald-400', text: 'fill-emerald-900 dark:fill-emerald-100', edge: 'stroke-emerald-600 dark:stroke-emerald-400', arrow: 'fill-emerald-600 dark:fill-emerald-400', glyph: '+', label: 'added' },
  removed: { fill: 'fill-red-100 dark:fill-red-950', stroke: 'stroke-red-600 dark:stroke-red-400', text: 'fill-red-900 dark:fill-red-100', edge: 'stroke-red-600 dark:stroke-red-400', arrow: 'fill-red-600 dark:fill-red-400', glyph: '−', label: 'removed' },
  changed: { fill: 'fill-amber-100 dark:fill-amber-950', stroke: 'stroke-amber-600 dark:stroke-amber-400', text: 'fill-amber-900 dark:fill-amber-100', edge: 'stroke-amber-600 dark:stroke-amber-400', arrow: 'fill-amber-600 dark:fill-amber-400', glyph: '~', label: 'changed' },
  unchanged: { fill: 'fill-white dark:fill-zinc-900', stroke: 'stroke-zinc-400 dark:stroke-zinc-500', text: 'fill-zinc-800 dark:fill-zinc-100', edge: 'stroke-zinc-400 dark:stroke-zinc-500', arrow: 'fill-zinc-400 dark:fill-zinc-500', glyph: '', label: '' },
};

/** Visual node style per model type (C4 conventions; databases rounded, people circular-ish, externals dashed). */
export function nodeStyle(n: ModelNode): { rx: number; dashed: boolean; badge: string } {
  const t = n.type;
  return {
    rx: t === 'person' ? 22 : t === 'database' || t === 'datastore' || t === 'table' ? 14 : t === 'process' ? 18 : 6,
    dashed: t === 'external' || t === 'external_system' || n.tags.includes('external') || n.tags.includes('proposed'),
    badge: t.replace(/_/g, ' '),
  };
}

/** Edges touching a node (side panel). */
export function edgesOf(model: DiagramModel, id: string) {
  const label = new Map(model.nodes.map((n) => [n.id, n.label]));
  return {
    outgoing: model.edges.filter((e) => e.from === id).map((e) => ({ id: e.id, other: e.to, otherLabel: label.get(e.to) ?? e.to, label: e.label ?? e.type ?? '' })),
    incoming: model.edges.filter((e) => e.to === id).map((e) => ({ id: e.id, other: e.from, otherLabel: label.get(e.from) ?? e.from, label: e.label ?? e.type ?? '' })),
  };
}

/** Case-insensitive search over id/label/technology/type; returns matching node ids (for highlighting / jump). */
export function searchNodes(model: DiagramModel, q: string): string[] {
  const s = q.trim().toLowerCase();
  if (!s) return [];
  return model.nodes.filter((n) => [n.id, n.label, n.technology ?? '', n.type, n.group ?? ''].some((v) => v.toLowerCase().includes(s))).map((n) => n.id);
}

// ------------------------------------------------------------------ ADR / version helpers (UI hints; the platform enforces)
export type AdrStatus = 'proposed' | 'accepted' | 'superseded' | 'deprecated';
export interface AdrLike { status: AdrStatus; pendingApprovalId: string | null; decision: string }
export function adrActions(a: AdrLike, roles: { canWrite: boolean; canApprove: boolean }) {
  const proposed = a.status === 'proposed';
  return {
    edit: roles.canWrite && proposed && !a.pendingApprovalId,
    requestAcceptance: roles.canApprove && proposed && !a.pendingApprovalId && a.decision.trim().length > 0,
    deprecate: roles.canApprove && (a.status === 'proposed' || a.status === 'accepted'),
    supersede: roles.canWrite && a.status === 'accepted',
    awaitingApproval: !!a.pendingApprovalId,
  };
}

/** Badge tone keyword for ADR / version statuses (maps onto lib/status tones). */
export function archStatusKey(s: string): string {
  switch (s) {
    case 'accepted': case 'current': return 'approved';
    case 'proposed': return 'draft';
    case 'pending_approval': return 'awaiting_approval';
    case 'deprecated': return 'cancelled';
    default: return s;
  }
}

/** Version pair defaults for the diff view: (previous, selected) or (selected-1, selected). */
export function defaultDiffPair(versions: readonly number[], selected: number | null): { from: number; to: number } | null {
  const vs = [...new Set(versions)].sort((a, b) => a - b);
  if (vs.length < 2) return null;
  const to = selected && vs.includes(selected) && vs.indexOf(selected) > 0 ? selected : vs[vs.length - 1]!;
  return { from: vs[vs.indexOf(to) - 1]!, to };
}

/** Diff summary line, e.g. "+1 / −0 / ~2 nodes · +1 / −1 / ~0 edges". */
export function diffSummary(t: { nodes: { added: number; removed: number; changed: number }; edges: { added: number; removed: number; changed: number } }): string {
  const f = (c: { added: number; removed: number; changed: number }) => `+${c.added} / −${c.removed} / ~${c.changed}`;
  return `${f(t.nodes)} nodes · ${f(t.edges)} edges`;
}

/** Parse a comma/newline separated list (paths, owners) into a trimmed, de-duplicated array. */
export const parseList = (s: string) => [...new Set(s.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean))];

export { fit as fitText };
