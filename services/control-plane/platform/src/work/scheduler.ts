/**
 * Frontier computation (docs/03 §5.1). Pure. A task is ready when every predecessor is completed (or skipped,
 * for joins), conditional edges evaluate true, fan-out sources have an approved output contract and it is not blocked.
 * Selection orders by priority and avoids ownership-path conflicts with active tasks.
 */
import type { NodeKind, TaskStatus } from '../common/contracts.js';
import { topologicalOrder } from './descriptor.js';
import { TASK_ACTIVE } from './state-machines.js';

export interface SchedTask {
  taskId: string; nodeId: string; status: TaskStatus; dependsOn: string[]; ownershipPaths: string[];
  priority: number; blocked: boolean; nodeKind: NodeKind; outputContract?: string;
}
export interface SchedEdge { from: string; to: string; kind: 'fixed' | 'conditional' | 'fan_out'; condition?: string }
export interface Frontier {
  ready: SchedTask[];
  waiting: Array<{ taskId: string; nodeId: string; reason: 'dependency_pending' | 'condition_pending' | 'contract_not_approved'; on: string[] }>;
  skipped: Array<{ taskId: string; nodeId: string; reason: 'condition_false' | 'predecessor_skipped'; on: string[] }>;
  blocked: Array<{ taskId: string; nodeId: string; reason: 'dependency_failed' | 'blocked_flag'; on: string[] }>;
  order: Map<string, number>;
}

export function computeFrontier(input: { tasks: SchedTask[]; edges?: SchedEdge[]; evaluateCondition?: (c: string, e: SchedEdge) => boolean | undefined; approvedContracts?: ReadonlySet<string> }): Frontier {
  const edges = input.edges ?? [];
  const byNode = new Map(input.tasks.map((t) => [t.nodeId, t]));
  const preds = new Map(input.tasks.map((t) => [t.nodeId, [...new Set([...t.dependsOn, ...edges.filter((e) => e.to === t.nodeId).map((e) => e.from)])]]));
  const topo = topologicalOrder(input.tasks.map((t) => t.nodeId), preds);
  if (!topo.ok) throw new Error(`task graph has a cycle: ${topo.cycle.join(' → ')}`);
  const order = new Map(topo.order.map((id, i) => [id, i]));
  const eff = new Map<string, 'completed' | 'skipped' | 'failed' | 'open'>();
  const out: Frontier = { ready: [], waiting: [], skipped: [], blocked: [], order };
  for (const nodeId of topo.order) {
    const t = byNode.get(nodeId)!;
    if (t.status === 'completed') { eff.set(nodeId, 'completed'); continue; }
    if (t.status === 'failed' || t.status === 'cancelled') { eff.set(nodeId, 'failed'); continue; }
    eff.set(nodeId, 'open');
    if (t.status !== 'pending' && t.status !== 'ready') continue;
    const ps = preds.get(nodeId)!;
    const failed = ps.filter((p) => eff.get(p) === 'failed');
    if (failed.length) { out.blocked.push({ taskId: t.taskId, nodeId, reason: 'dependency_failed', on: failed }); continue; }
    const skippedPreds = ps.filter((p) => eff.get(p) === 'skipped');
    if ((skippedPreds.length && t.nodeKind !== 'join') || (t.nodeKind === 'join' && ps.length > 0 && skippedPreds.length === ps.length)) {
      eff.set(nodeId, 'skipped'); out.skipped.push({ taskId: t.taskId, nodeId, reason: 'predecessor_skipped', on: skippedPreds }); continue;
    }
    const pendingPreds = ps.filter((p) => eff.get(p) === 'open');
    if (pendingPreds.length) { out.waiting.push({ taskId: t.taskId, nodeId, reason: 'dependency_pending', on: pendingPreds }); continue; }
    const incoming = edges.filter((e) => e.to === nodeId && eff.get(e.from) === 'completed');
    const falseConds = incoming.filter((e) => e.kind === 'conditional' && input.evaluateCondition?.(e.condition!, e) === false);
    if (falseConds.length) { eff.set(nodeId, 'skipped'); out.skipped.push({ taskId: t.taskId, nodeId, reason: 'condition_false', on: falseConds.map((e) => e.from) }); continue; }
    const undecided = incoming.filter((e) => e.kind === 'conditional' && input.evaluateCondition?.(e.condition!, e) === undefined);
    if (undecided.length) { out.waiting.push({ taskId: t.taskId, nodeId, reason: 'condition_pending', on: undecided.map((e) => e.from) }); continue; }
    const gate = incoming.filter((e) => e.kind === 'fan_out' && byNode.get(e.from)?.outputContract && !input.approvedContracts?.has(e.from));
    if (gate.length) { out.waiting.push({ taskId: t.taskId, nodeId, reason: 'contract_not_approved', on: gate.map((e) => e.from) }); continue; }
    if (t.blocked) { out.blocked.push({ taskId: t.taskId, nodeId, reason: 'blocked_flag', on: [] }); continue; }
    out.ready.push(t);
  }
  return out;
}

// ---------------------------------------------------------------- ownership conflicts (EV7)
const norm = (p: string) => { let s = p.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/'); while (s.startsWith('./')) s = s.slice(2); return s.startsWith('/') ? s.slice(1) : s; };
const isGlob = (p: string) => /[*?[{]/.test(p);
function staticPrefix(glob: string): string {
  const segs = norm(glob).split('/'); const out: string[] = [];
  for (const s of segs) { if (isGlob(s)) break; out.push(s); }
  if (out.length === segs.length) return out.join('/');
  return out.length ? `${out.join('/')}/` : '';
}
const asDir = (p: string) => (p.endsWith('/') ? p : `${p}/`);
const nested = (a: string, b: string) => a === b || asDir(b).startsWith(asDir(a)) || asDir(a).startsWith(asDir(b));
function simpleGlob(glob: string): RegExp {
  let re = ''; const g = norm(glob);
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*') { if (g[i + 1] === '*') { const slash = g[i + 2] === '/'; re += slash ? '(?:.*/)?' : '.*'; i += slash ? 2 : 1; } else re += '[^/]*'; }
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^$()|[\]\\{}]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}
export function pathsOverlap(a: string, b: string): boolean {
  const x = norm(a); const y = norm(b);
  if (x === '' || y === '') return true;
  const gx = isGlob(x); const gy = isGlob(y);
  if (!gx && !gy) return nested(x.replace(/\/$/, ''), y.replace(/\/$/, ''));
  if (gx && gy) { const px = staticPrefix(x); const py = staticPrefix(y); return px === '' || py === '' || nested(px.replace(/\/$/, ''), py.replace(/\/$/, '')); }
  const [glob, lit] = gx ? [x, y] : [y, x];
  const p = staticPrefix(glob);
  if (p === '') return true;
  if (lit.endsWith('/')) return nested(p.replace(/\/$/, ''), lit.replace(/\/$/, ''));
  if (simpleGlob(glob).test(lit)) return true;
  return asDir(p).startsWith(asDir(lit));
}
export function ownershipConflict(a: readonly string[], b: readonly string[]): [string, string] | null {
  for (const x of a) for (const y of b) if (pathsOverlap(x, y)) return [x, y];
  return null;
}

export interface Selection { selected: SchedTask[]; deferred: Array<{ taskId: string; reason: 'ownership_conflict' | 'capacity'; conflictsWith?: string }> }
export function selectRunnable(ready: SchedTask[], active: SchedTask[], capacity: number, order?: Map<string, number>): Selection {
  const sorted = [...ready].sort((a, b) => b.priority - a.priority || (order?.get(a.nodeId) ?? 0) - (order?.get(b.nodeId) ?? 0) || a.taskId.localeCompare(b.taskId));
  const holders = active.filter((t) => TASK_ACTIVE.has(t.status));
  const selected: SchedTask[] = []; const deferred: Selection['deferred'] = [];
  for (const t of sorted) {
    if (selected.length >= capacity) { deferred.push({ taskId: t.taskId, reason: 'capacity' }); continue; }
    const conflictWith = [...holders, ...selected].find((h) => ownershipConflict(t.ownershipPaths, h.ownershipPaths));
    if (conflictWith) { deferred.push({ taskId: t.taskId, reason: 'ownership_conflict', conflictsWith: conflictWith.taskId }); continue; }
    selected.push(t);
  }
  return { selected, deferred };
}
