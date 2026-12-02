/**
 * Change impact (platform `traceability.impact`, Knowledge Graph dependents) and design → code traceability
 * (`traceability.designCode`). Pure, deterministic graph builders laid out with the layered `layoutDag` (same layout
 * as the lineage graph), rendered by components/traceability/trace-flow-graph.tsx.
 */
import { layoutDag, type DagOptions } from './dag';

export type ImpactBasis = 'graph' | 'heuristic';
export interface ImpactSeed { kind: 'work_item' | 'component' | 'module' | 'service'; key: string; label: string; found: boolean }
export interface ImpactHit { kind: string; key: string; depth: number; state: string | null; via: string }
export interface ImpactAffected { components: string[]; services: string[]; modules: string[]; endpoints: string[]; data: string[]; workItems: string[]; tests: string[] }
export interface ImpactReport {
  workItemId: string; projectId: string; basis: ImpactBasis; reason: string | null; seeds: ImpactSeed[]; hits: ImpactHit[];
  affected: ImpactAffected; graphBlastRadius: 'low' | 'medium' | 'high' | null; analyzedAt: string;
}
export interface DesignCodeView {
  workItemId: string;
  designs: Array<{ evidenceId: string; taskId: string; role: string | null; schema: string; title: string; ownershipPaths: string[]; createdAt: string }>;
  changes: Array<{ ref: string; repo: string; sha: string; number: number | null; url: string; mergedAt: string; files: string[] }>;
  links: Array<{ designEvidenceId: string; changeRef: string; basis: 'ownership' | 'work_item'; files: string[] }>;
  modules: Array<{ changeRef: string; path: string; components: string[] }>;
}

export const FLOW_NODE_KINDS = ['work', 'design', 'code', 'module', 'component', 'service', 'endpoint', 'data', 'test', 'other'] as const;
export type FlowNodeKind = (typeof FLOW_NODE_KINDS)[number];
export interface FlowNode { id: string; kind: FlowNodeKind; title: string; subtitle: string | null; status: string | null; href: string | null }
export interface FlowEdge { id: string; from: string; to: string; label: string; dashed: boolean }
export interface LaidFlowNode extends FlowNode { x: number; y: number }
export interface FlowGraph { nodes: LaidFlowNode[]; edges: FlowEdge[]; counts: Partial<Record<FlowNodeKind, number>>; truncated: number }

export const AFFECTED_LABEL: Record<keyof ImpactAffected, string> = {
  services: 'Services', components: 'Components', endpoints: 'API endpoints', data: 'Data stores / tables', modules: 'Modules', workItems: 'Work items', tests: 'Tests',
};

const hitKind = (k: string, key: string): FlowNodeKind => {
  if (k === 'component') return 'component';
  if (k === 'service') return 'service';
  if (k === 'api_endpoint') return 'endpoint';
  if (k === 'datastore' || k === 'table') return 'data';
  if (k === 'work_item') return 'work';
  if (k === 'test_run') return 'test';
  if (k === 'module') return isTestModule(key) ? 'test' : 'module';
  return 'other';
};
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|e2e)(\/|$)|\.(test|spec)\.[a-z0-9]+$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/i;
const isTestModule = (key: string) => TEST_PATH.test(key.slice(key.indexOf(':') + 1));
/** Short label of a KG identity key: module `repo:path` → path, component `repo#name` → name, `work_item:X` → X. */
export function shortKey(key: string): string {
  if (key.startsWith('work_item:')) return key.slice('work_item:'.length);
  const hash = key.lastIndexOf('#');
  if (hash > 0) return key.slice(hash + 1);
  const colon = key.indexOf(':');
  return colon > 0 && key.includes('/') && !key.startsWith('svc:') ? key.slice(colon + 1) : key;
}
const wiHref = (id: string) => `/work/${encodeURIComponent(id)}`;

function finish(nodes: Map<string, FlowNode>, edges: Map<string, FlowEdge>, truncated: number, layout?: DagOptions): FlowGraph {
  const list = [...nodes.values()];
  const es = [...edges.values()].sort((a, b) => a.id.localeCompare(b.id));
  const laid = layoutDag(list.map((n) => ({ id: n.id })), es.map((e) => ({ from: e.from, to: e.to })), layout);
  const byId = new Map(list.map((n) => [n.id, n]));
  const counts: Partial<Record<FlowNodeKind, number>> = {};
  for (const n of list) counts[n.kind] = (counts[n.kind] ?? 0) + 1;
  return { nodes: laid.nodes.map((l) => ({ ...byId.get(l.id)!, x: l.x, y: l.y })), edges: es, counts, truncated };
}

/** Change → seeds (what the change touches) → dependents found by the graph (closest first, bounded). */
export function buildImpactGraph(r: ImpactReport, opts: { max?: number; layout?: DagOptions } = {}): FlowGraph {
  const nodes = new Map<string, FlowNode>();
  const edges = new Map<string, FlowEdge>();
  const link = (from: string, to: string, label: string, dashed = false) => { if (from !== to && nodes.has(from) && nodes.has(to)) edges.set(`${from}->${to}`, { id: `${from}->${to}`, from, to, label, dashed }); };
  nodes.set('change', { id: 'change', kind: 'work', title: 'This change', subtitle: r.workItemId, status: null, href: wiHref(r.workItemId) });
  for (const s of r.seeds) {
    if (s.kind === 'work_item' && s.key === `work_item:${r.workItemId}`) continue;
    nodes.set(`s:${s.key}`, { id: `s:${s.key}`, kind: hitKind(s.kind, s.key), title: s.label || shortKey(s.key), subtitle: s.found ? s.kind : `${s.kind} · not in graph`, status: s.found ? null : 'unknown', href: null });
    link('change', `s:${s.key}`, 'touches', !s.found);
  }
  const max = opts.max ?? 60;
  const hits = [...r.hits].sort((a, b) => a.depth - b.depth || a.key.localeCompare(b.key));
  for (const h of hits.slice(0, max)) {
    const id = `h:${h.kind}:${h.key}`;
    const kind = hitKind(h.kind, h.key);
    const wi = kind === 'work' ? shortKey(h.key) : null;
    nodes.set(id, { id, kind, title: shortKey(h.key), subtitle: `${h.kind} · depth ${h.depth}`, status: h.state, href: wi ? wiHref(wi) : null });
    const from = h.via === `work_item:${r.workItemId}` ? 'change' : `s:${h.via}`;
    link(nodes.has(from) ? from : 'change', id, 'depended on by');
  }
  return finish(nodes, edges, Math.max(0, hits.length - max), opts.layout);
}

/** Work item → designs → merged changes (labelled by link basis) → changed files → architecture components. */
export function buildDesignCodeGraph(v: DesignCodeView, opts: { maxFiles?: number; layout?: DagOptions } = {}): FlowGraph {
  const nodes = new Map<string, FlowNode>();
  const edges = new Map<string, FlowEdge>();
  const link = (from: string, to: string, label: string, dashed = false) => { if (from !== to && nodes.has(from) && nodes.has(to)) edges.set(`${from}->${to}`, { id: `${from}->${to}`, from, to, label, dashed }); };
  nodes.set('work', { id: 'work', kind: 'work', title: 'Work item', subtitle: v.workItemId, status: null, href: wiHref(v.workItemId) });
  for (const d of v.designs) {
    nodes.set(`d:${d.evidenceId}`, { id: `d:${d.evidenceId}`, kind: 'design', title: d.title || d.schema, subtitle: `${d.schema}${d.role ? ` · ${d.role}` : ''}`, status: null, href: `/evidence/record/${encodeURIComponent(d.evidenceId)}` });
    link('work', `d:${d.evidenceId}`, 'designed');
  }
  for (const c of v.changes) {
    nodes.set(`c:${c.ref}`, { id: `c:${c.ref}`, kind: 'code', title: c.number ? `PR #${c.number}` : c.sha.slice(0, 10), subtitle: c.repo, status: 'merged', href: c.url || null });
    const linked = v.links.filter((l) => l.changeRef === c.ref);
    for (const l of linked) link(`d:${l.designEvidenceId}`, `c:${c.ref}`, l.basis === 'ownership' ? `implements (${l.files.length} owned file${l.files.length === 1 ? '' : 's'})` : 'same story', l.basis !== 'ownership');
    if (!linked.length) link('work', `c:${c.ref}`, 'merged', true);
  }
  const max = opts.maxFiles ?? 40;
  let truncated = 0;
  const perChange = new Map<string, number>();
  for (const m of v.modules) {
    const n = perChange.get(m.changeRef) ?? 0;
    if (n >= max) { truncated++; continue; }
    perChange.set(m.changeRef, n + 1);
    const id = `m:${m.path}`;
    if (!nodes.has(id)) nodes.set(id, { id, kind: isTestModule(`x:${m.path}`) ? 'test' : 'module', title: m.path.split('/').pop() || m.path, subtitle: m.path, status: null, href: null });
    link(`c:${m.changeRef}`, id, 'changes');
    for (const comp of m.components) {
      const cid = `k:${comp}`;
      if (!nodes.has(cid)) nodes.set(cid, { id: cid, kind: 'component', title: comp, subtitle: 'component', status: null, href: null });
      link(id, cid, 'part of');
    }
  }
  return finish(nodes, edges, truncated, opts.layout);
}

/** Design artifacts without any linked merged change (a design → code gap). */
export const unlinkedDesigns = (v: DesignCodeView) => v.designs.filter((d) => !v.links.some((l) => l.designEvidenceId === d.evidenceId));
