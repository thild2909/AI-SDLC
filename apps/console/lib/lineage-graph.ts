/**
 * Work item lineage graph (pure, deterministic): work item → acceptance criteria → plan nodes / tasks → evidence →
 * approvals → releases. Built from queries the console already has (workItems.get, specs.version, plans.get,
 * workItems.traceability) and laid out with the layered `layoutDag`. Edges always point forward so the layout is a
 * DAG; "evidence proves AC" is carried as node detail instead of a back edge.
 * Spec: docs/superpowers/specs/2026-12-02-work-item-lineage-graph-design.md
 */
import { layoutDag, type DagOptions } from './dag';

export const LINEAGE_NODE_KINDS = ['work', 'ac', 'task', 'evidence', 'approval', 'release'] as const;
export type LineageNodeKind = (typeof LINEAGE_NODE_KINDS)[number];
export const LINEAGE_EDGE_KINDS = ['specifies', 'implements', 'depends', 'plans', 'produced', 'approves', 'ships'] as const;
export type LineageEdgeKind = (typeof LINEAGE_EDGE_KINDS)[number];

export interface LineageInput {
  workItem: { workItemId: string; title: string; status: string; kind?: string; tasks?: readonly { taskId: string; nodeId: string; title: string; role?: string | null; status: string; verificationStatus?: string }[] };
  acceptanceCriteria?: readonly { acId: string; statement?: string }[] | null;
  plan?: {
    nodes: readonly { id: string; title: string; kind?: string; role?: string | undefined; sideEffectClass?: string; dependsOn?: readonly string[]; acceptanceRefs?: readonly string[] }[];
    edges?: readonly { from: string; to: string; kind?: string }[];
    nodeStatus?: Readonly<Record<string, { taskId: string; status: string; verificationStatus: string } | undefined>>;
  } | null;
  traceability?: readonly { acId: string; tasks: readonly string[]; commits: readonly string[]; tests: readonly string[]; evidenceIds: readonly string[]; approvals: readonly string[]; releases: readonly string[]; unexamined: boolean }[] | null;
}

export interface LineageNode {
  id: string; kind: LineageNodeKind; title: string; subtitle: string | null; status: string | null;
  /** Kind-specific facts for the detail panel. */
  detail: {
    workItemId?: string; acId?: string; statement?: string; unexamined?: boolean; commits?: string[]; tests?: string[];
    nodeId?: string; taskId?: string | null; role?: string | null; verificationStatus?: string | null; sideEffectClass?: string | null;
    evidenceId?: string; approvalId?: string; releaseId?: string; proves?: string[];
  };
}
export interface LineageEdge { id: string; from: string; to: string; kind: LineageEdgeKind }
export interface LaidLineageNode extends LineageNode { x: number; y: number; layer: number }
export interface LineageGraph {
  nodes: LaidLineageNode[]; edges: LineageEdge[]; width: number; height: number;
  counts: Record<LineageNodeKind, number>; cycle: string[];
}

const uniq = (xs: Iterable<string>) => [...new Set(xs)].sort();

export function buildLineageGraph(input: LineageInput, opts: { hidden?: ReadonlySet<LineageNodeKind>; layout?: DagOptions } = {}): LineageGraph {
  const nodes = new Map<string, LineageNode>();
  const edges = new Map<string, LineageEdge>();
  const add = (n: LineageNode) => { if (!nodes.has(n.id)) nodes.set(n.id, n); return nodes.get(n.id)!; };
  const link = (from: string, to: string, kind: LineageEdgeKind) => {
    if (from === to) return;
    const id = `${from}->${to}`;
    if (!edges.has(id)) edges.set(id, { id, from, to, kind });
  };
  const w = input.workItem;
  add({ id: 'work', kind: 'work', title: w.title, subtitle: w.kind ?? null, status: w.status, detail: { workItemId: w.workItemId } });

  // acceptance criteria (spec first, then any AC only known to traceability)
  const rows = input.traceability ?? [];
  const rowByAc = new Map(rows.map((r) => [r.acId, r]));
  const acIds = uniq([...(input.acceptanceCriteria ?? []).map((a) => a.acId), ...rows.map((r) => r.acId)]);
  const statement = new Map((input.acceptanceCriteria ?? []).map((a) => [a.acId, a.statement ?? '']));
  for (const acId of acIds) {
    const r = rowByAc.get(acId);
    add({
      id: `ac:${acId}`, kind: 'ac', title: statement.get(acId) || acId, subtitle: acId,
      status: r ? (r.unexamined ? 'unexamined' : 'examined') : null,
      detail: { acId, statement: statement.get(acId) ?? '', unexamined: r?.unexamined ?? false, commits: [...(r?.commits ?? [])], tests: [...(r?.tests ?? [])] },
    });
    link('work', `ac:${acId}`, 'specifies');
  }

  // plan nodes / tasks
  const taskNodeByTaskId = new Map<string, string>();
  const status = input.plan?.nodeStatus ?? {};
  const liveTask = new Map((w.tasks ?? []).map((t) => [t.nodeId, t]));
  for (const p of input.plan?.nodes ?? []) {
    const st = status[p.id]; const t = liveTask.get(p.id);
    const taskId = st?.taskId ?? t?.taskId ?? null;
    add({
      id: `task:${p.id}`, kind: 'task', title: p.title, subtitle: p.role ?? p.kind ?? null, status: st?.status ?? t?.status ?? 'planned',
      detail: { nodeId: p.id, taskId, role: p.role ?? null, verificationStatus: st?.verificationStatus ?? t?.verificationStatus ?? 'unverified', sideEffectClass: p.sideEffectClass ?? null },
    });
    if (taskId) taskNodeByTaskId.set(taskId, `task:${p.id}`);
  }
  for (const t of w.tasks ?? []) {
    if (nodes.has(`task:${t.nodeId}`)) { taskNodeByTaskId.set(t.taskId, `task:${t.nodeId}`); continue; }
    add({ id: `task:${t.nodeId}`, kind: 'task', title: t.title, subtitle: t.role ?? null, status: t.status,
      detail: { nodeId: t.nodeId, taskId: t.taskId, role: t.role ?? null, verificationStatus: t.verificationStatus ?? 'unverified', sideEffectClass: null } });
    taskNodeByTaskId.set(t.taskId, `task:${t.nodeId}`);
  }
  for (const p of input.plan?.nodes ?? []) {
    for (const d of p.dependsOn ?? []) if (nodes.has(`task:${d}`)) link(`task:${d}`, `task:${p.id}`, 'depends');
    for (const ac of p.acceptanceRefs ?? []) if (nodes.has(`ac:${ac}`)) link(`ac:${ac}`, `task:${p.id}`, 'implements');
  }
  for (const e of input.plan?.edges ?? []) if (nodes.has(`task:${e.from}`) && nodes.has(`task:${e.to}`)) link(`task:${e.from}`, `task:${e.to}`, 'depends');

  // evidence / approvals / releases per traceability row
  const proves = new Map<string, Set<string>>();
  for (const r of rows) {
    const sources = uniq(r.tasks.map((t) => taskNodeByTaskId.get(t)).filter((x): x is string => !!x));
    const from = sources.length ? sources : [`ac:${r.acId}`];
    for (const id of r.evidenceIds) {
      add({ id: `ev:${id}`, kind: 'evidence', title: id, subtitle: null, status: null, detail: { evidenceId: id } });
      (proves.get(id) ?? proves.set(id, new Set()).get(id)!).add(r.acId);
      for (const s of from) link(s, `ev:${id}`, 'produced');
    }
    for (const id of r.approvals) {
      add({ id: `appr:${id}`, kind: 'approval', title: id, subtitle: null, status: null, detail: { approvalId: id } });
      for (const s of from) link(s, `appr:${id}`, 'approves');
    }
    for (const id of r.releases) {
      add({ id: `rel:${id}`, kind: 'release', title: id, subtitle: null, status: null, detail: { releaseId: id } });
      for (const s of from) link(s, `rel:${id}`, 'ships');
    }
  }
  for (const [id, acs] of proves) nodes.get(`ev:${id}`)!.detail.proves = uniq(acs);

  // root orphan tasks under the work item
  const hasIncoming = new Set([...edges.values()].map((e) => e.to));
  for (const n of nodes.values()) if (n.kind === 'task' && !hasIncoming.has(n.id)) link('work', n.id, 'plans');

  // filter hidden kinds (the work item root always stays)
  const hidden = opts.hidden ?? new Set<LineageNodeKind>();
  const shown = [...nodes.values()].filter((n) => n.kind === 'work' || !hidden.has(n.kind));
  const shownIds = new Set(shown.map((n) => n.id));
  const shownEdges = [...edges.values()].filter((e) => shownIds.has(e.from) && shownIds.has(e.to)).sort((a, b) => a.id.localeCompare(b.id));

  const counts = Object.fromEntries(LINEAGE_NODE_KINDS.map((k) => [k, 0])) as Record<LineageNodeKind, number>;
  for (const n of nodes.values()) counts[n.kind]++;

  const layout = layoutDag(shown.map((n) => ({ id: n.id })), shownEdges.map((e) => ({ from: e.from, to: e.to, kind: e.kind })), opts.layout);
  const byId = new Map(shown.map((n) => [n.id, n]));
  const laid = layout.nodes.map((l) => ({ ...byId.get(l.id)!, x: l.x, y: l.y, layer: l.layer }));
  return { nodes: laid, edges: shownEdges, width: layout.width, height: layout.height, counts, cycle: layout.cycle };
}
