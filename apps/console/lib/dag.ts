/**
 * Layered (Sugiyama-lite) layout for the plan DAG (WorkflowDescriptor nodes + edges). Pure and deterministic.
 * - layer = longest path from a root (Kahn order);
 * - order within a layer = barycenter of predecessors, ties by id;
 * - cycles are reported (never silently drawn as a DAG) and their nodes put in a trailing layer.
 */
export interface DagInputNode { id: string; dependsOn?: readonly string[] }
export interface DagInputEdge { from: string; to: string; kind?: string }
export interface LaidNode { id: string; layer: number; order: number; x: number; y: number }
export interface LaidEdge { from: string; to: string; kind: string; path: string }
export interface DagLayout {
  nodes: LaidNode[]; edges: LaidEdge[]; width: number; height: number;
  cycle: string[]; missingDeps: { node: string; dep: string }[];
}
export interface DagOptions { nodeWidth?: number; nodeHeight?: number; gapX?: number; gapY?: number; pad?: number }

export function layoutDag(nodes: readonly DagInputNode[], edges: readonly DagInputEdge[] = [], o: DagOptions = {}): DagLayout {
  const nw = o.nodeWidth ?? 168; const nh = o.nodeHeight ?? 48; const gx = o.gapX ?? 64; const gy = o.gapY ?? 20; const pad = o.pad ?? 16;
  const ids = new Set(nodes.map((n) => n.id));
  const missingDeps: DagLayout['missingDeps'] = [];
  const edgeMap = new Map<string, DagInputEdge>();
  for (const n of nodes) for (const d of n.dependsOn ?? []) {
    if (!ids.has(d)) { missingDeps.push({ node: n.id, dep: d }); continue; }
    if (d !== n.id) edgeMap.set(`${d}->${n.id}`, { from: d, to: n.id, kind: 'fixed' });
  }
  for (const e of edges) {
    if (!ids.has(e.from) || !ids.has(e.to) || e.from === e.to) continue;
    edgeMap.set(`${e.from}->${e.to}`, { from: e.from, to: e.to, kind: e.kind ?? 'fixed' });
  }
  const allEdges = [...edgeMap.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  const preds = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  const succs = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  for (const e of allEdges) { preds.get(e.to)!.push(e.from); succs.get(e.from)!.push(e.to); }

  // Kahn with longest-path layering
  const indeg = new Map<string, number>(nodes.map((n) => [n.id, preds.get(n.id)!.length]));
  const layer = new Map<string, number>();
  const queue = [...nodes.map((n) => n.id).filter((id) => indeg.get(id) === 0)].sort();
  for (const id of queue) layer.set(id, 0);
  while (queue.length) {
    const id = queue.shift()!;
    for (const s of succs.get(id)!) {
      layer.set(s, Math.max(layer.get(s) ?? 0, layer.get(id)! + 1));
      indeg.set(s, indeg.get(s)! - 1);
      if (indeg.get(s) === 0) { queue.push(s); queue.sort(); }
    }
  }
  const cycle = nodes.map((n) => n.id).filter((id) => indeg.get(id)! > 0).sort();
  const maxLayer = Math.max(-1, ...[...layer.values()]);
  for (const id of cycle) layer.set(id, maxLayer + 1);

  // order within layers by barycenter of already-placed predecessors
  const layers: string[][] = [];
  for (const n of nodes) { const l = layer.get(n.id)!; (layers[l] ??= []).push(n.id); }
  const pos = new Map<string, number>();
  layers.forEach((ids0, l) => {
    const ids1 = [...(ids0 ?? [])];
    const bary = (id: string) => {
      const ps = preds.get(id)!.filter((p) => (layer.get(p) ?? 0) < l && pos.has(p));
      return ps.length ? ps.reduce((a, p) => a + pos.get(p)!, 0) / ps.length : Number.POSITIVE_INFINITY;
    };
    ids1.sort((a, b) => { const d = bary(a) - bary(b); return Number.isNaN(d) || d === 0 ? a.localeCompare(b) : d; });
    ids1.forEach((id, i) => pos.set(id, i));
    layers[l] = ids1;
  });

  const maxRows = Math.max(1, ...layers.map((l) => l?.length ?? 0));
  const laid: LaidNode[] = [];
  const at = new Map<string, LaidNode>();
  layers.forEach((ids1, l) => {
    const rows = ids1?.length ?? 0;
    const offset = ((maxRows - rows) * (nh + gy)) / 2; // vertically centre short layers
    (ids1 ?? []).forEach((id, i) => {
      const n: LaidNode = { id, layer: l, order: i, x: pad + l * (nw + gx), y: pad + offset + i * (nh + gy) };
      laid.push(n); at.set(id, n);
    });
  });
  const laidEdges: LaidEdge[] = allEdges.map((e) => {
    const a = at.get(e.from)!; const b = at.get(e.to)!;
    const x1 = a.x + nw; const y1 = a.y + nh / 2; const x2 = b.x; const y2 = b.y + nh / 2;
    const back = x2 <= x1; // cycle / same-layer edge: route as an arc
    const cx = back ? Math.max(x1, x2) + gx : (x1 + x2) / 2;
    const path = `M${x1},${y1} C${cx},${y1} ${back ? cx : cx},${y2} ${x2},${y2}`;
    return { from: e.from, to: e.to, kind: e.kind ?? 'fixed', path };
  });
  const width = pad * 2 + Math.max(1, layers.length) * nw + Math.max(0, layers.length - 1) * gx;
  const height = pad * 2 + maxRows * nh + (maxRows - 1) * gy;
  return { nodes: laid.sort((a, b) => a.layer - b.layer || a.order - b.order), edges: laidEdges, width, height, cycle, missingDeps };
}

/** Plan view-model: descriptor nodes + per-node live status (from `plans.get().nodeStatus`). */
export interface PlanNodeLike { id: string; title: string; description?: string | null | undefined; kind?: string; role?: string | undefined; sideEffectClass?: string; dependsOn?: readonly string[] }
export interface PlanNodeStatus { taskId: string; status: string; verificationStatus: string }
export interface PlanGraphNode extends LaidNode { title: string; description: string | null; kind: string; role: string | null; sideEffectClass: string | null; taskId: string | null; status: string; verificationStatus: string }
export interface PlanGraph extends Omit<DagLayout, 'nodes'> { nodes: PlanGraphNode[]; counts: Record<string, number> }

/** Lays out the plan and joins node status; nodes without a task yet are `planned` (never shown as done). */
export function buildPlanGraph(
  nodes: readonly PlanNodeLike[], edges: readonly DagInputEdge[] = [], nodeStatus: Readonly<Record<string, PlanNodeStatus | undefined>> = {}, o: DagOptions = {},
): PlanGraph {
  const layout = layoutDag(nodes, edges, o);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const counts: Record<string, number> = {};
  const laid = layout.nodes.map((n) => {
    const src = byId.get(n.id)!;
    const st = nodeStatus[n.id];
    const status = st?.status ?? 'planned';
    counts[status] = (counts[status] ?? 0) + 1;
    return { ...n, title: src.title, description: src.description ?? null, kind: src.kind ?? 'agent', role: src.role ?? null, sideEffectClass: src.sideEffectClass ?? null, taskId: st?.taskId ?? null, status, verificationStatus: st?.verificationStatus ?? 'unverified' };
  });
  return { ...layout, nodes: laid, counts };
}

/** Truncate a label to fit a node box (approximate monospace width). */
export function fitLabel(s: string, maxChars: number): string {
  return s.length <= maxChars ? s : `${s.slice(0, Math.max(1, maxChars - 1))}…`;
}
