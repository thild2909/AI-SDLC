/**
 * Workflow descriptor validation and sealing — docs/03 §5.1 (OM1). A descriptor is a DAG of TaskNodes.
 * Sealing computes profileHash = sha256(canonical descriptor without profileHash); a sealed descriptor is immutable.
 */
import { WorkflowDescriptor } from '../common/contracts.js';
import { hashObject } from '../common/util.js';

export type DescriptorErrorCode =
  | 'SCHEMA' | 'DUPLICATE_NODE_ID' | 'UNKNOWN_DEPENDENCY' | 'UNKNOWN_EDGE_NODE' | 'SELF_DEPENDENCY' | 'CYCLE'
  | 'JOIN_ARITY' | 'CONDITION_MISSING' | 'COMMAND_MISSING' | 'ROLE_MISSING' | 'UNKNOWN_ACCEPTANCE_REF' | 'SEAL_MISMATCH';
export interface DescriptorError { code: DescriptorErrorCode; message: string; nodeId?: string; path?: string[] }
export interface DescriptorValidation { ok: boolean; errors: DescriptorError[]; descriptor?: WorkflowDescriptor; order?: string[] }

export function predecessors(desc: Pick<WorkflowDescriptor, 'nodes' | 'edges'>): Map<string, string[]> {
  const m = new Map<string, Set<string>>();
  for (const n of desc.nodes) m.set(n.id, new Set(n.dependsOn ?? []));
  for (const e of desc.edges ?? []) m.get(e.to)?.add(e.from);
  return new Map([...m].map(([k, v]) => [k, [...v]]));
}

export function validateDescriptor(input: unknown, opts: { knownAcceptanceIds?: Iterable<string> } = {}): DescriptorValidation {
  const parsed = WorkflowDescriptor.safeParse(input);
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map((i) => ({ code: 'SCHEMA' as const, message: `${i.path.join('.')}: ${i.message}`, path: i.path.map(String) })) };
  const desc = parsed.data;
  const errors: DescriptorError[] = [];
  const ids = new Set<string>();
  for (const n of desc.nodes) {
    if (ids.has(n.id)) errors.push({ code: 'DUPLICATE_NODE_ID', nodeId: n.id, message: `duplicate node id ${n.id}` });
    ids.add(n.id);
  }
  const known = opts.knownAcceptanceIds ? new Set(opts.knownAcceptanceIds) : undefined;
  for (const n of desc.nodes) {
    for (const d of n.dependsOn) {
      if (d === n.id) errors.push({ code: 'SELF_DEPENDENCY', nodeId: n.id, message: `${n.id} depends on itself` });
      else if (!ids.has(d)) errors.push({ code: 'UNKNOWN_DEPENDENCY', nodeId: n.id, message: `${n.id} depends on unknown node ${d}` });
    }
    if (n.kind === 'command' && !n.command) errors.push({ code: 'COMMAND_MISSING', nodeId: n.id, message: `command node ${n.id} has no command` });
    if (n.kind === 'agent' && !n.role) errors.push({ code: 'ROLE_MISSING', nodeId: n.id, message: `agent node ${n.id} has no role` });
    if (known) for (const ac of n.acceptanceRefs) if (!known.has(ac)) errors.push({ code: 'UNKNOWN_ACCEPTANCE_REF', nodeId: n.id, message: `${n.id} references unknown acceptance criterion ${ac}` });
  }
  for (const e of desc.edges) {
    if (!ids.has(e.from)) errors.push({ code: 'UNKNOWN_EDGE_NODE', nodeId: e.from, message: `edge source ${e.from} is not a node` });
    if (!ids.has(e.to)) errors.push({ code: 'UNKNOWN_EDGE_NODE', nodeId: e.to, message: `edge target ${e.to} is not a node` });
    if (e.from === e.to) errors.push({ code: 'SELF_DEPENDENCY', nodeId: e.from, message: `edge ${e.from} → ${e.to} is a self loop` });
    if (e.kind === 'conditional' && !e.condition) errors.push({ code: 'CONDITION_MISSING', nodeId: e.to, message: `conditional edge ${e.from} → ${e.to} has no condition` });
  }
  if (errors.length) return { ok: false, errors, descriptor: desc };
  const preds = predecessors(desc);
  for (const n of desc.nodes) if (n.kind === 'join' && (preds.get(n.id)?.length ?? 0) < 2) errors.push({ code: 'JOIN_ARITY', nodeId: n.id, message: `join node ${n.id} needs at least 2 predecessors` });
  const topo = topologicalOrder(desc.nodes.map((n) => n.id), preds);
  if (!topo.ok) errors.push({ code: 'CYCLE', message: `dependency cycle: ${topo.cycle.join(' → ')}`, path: topo.cycle, nodeId: topo.cycle[0]! });
  return errors.length ? { ok: false, errors, descriptor: desc } : { ok: true, errors: [], descriptor: desc, order: topo.ok ? topo.order : [] };
}

/** Kahn's algorithm with declaration-order tie breaking; on failure returns one concrete cycle. */
export function topologicalOrder(ids: string[], preds: Map<string, string[]>): { ok: true; order: string[] } | { ok: false; cycle: string[] } {
  const indeg = new Map(ids.map((id) => [id, preds.get(id)?.length ?? 0]));
  const succ = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const id of ids) for (const p of preds.get(id) ?? []) succ.get(p)?.push(id);
  const queue = ids.filter((id) => indeg.get(id) === 0);
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const s of succ.get(id) ?? []) { indeg.set(s, indeg.get(s)! - 1); if (indeg.get(s) === 0) queue.push(s); }
  }
  if (order.length === ids.length) return { ok: true, order };
  const remaining = new Set(ids.filter((id) => !order.includes(id)));
  let cur = [...remaining][0]!;
  const seen: string[] = [];
  while (!seen.includes(cur)) { seen.push(cur); cur = (preds.get(cur) ?? []).find((p) => remaining.has(p))!; }
  const cycle = seen.slice(seen.indexOf(cur)).reverse();
  return { ok: false, cycle: [...cycle, cycle[0]!] };
}

export function computeProfileHash(desc: WorkflowDescriptor): string {
  const { profileHash: _ignored, ...rest } = desc;
  // the human description is presentation only: adding or rewording it never changes the sealed plan
  return hashObject({ ...rest, nodes: rest.nodes.map(({ description: _d, ...n }) => n) });
}

export type SealedDescriptor = Readonly<WorkflowDescriptor & { profileHash: string }>;

export class DescriptorValidationError extends Error {
  constructor(public readonly errors: DescriptorError[]) { super(`invalid workflow descriptor: ${errors.map((e) => e.message).join('; ')}`); this.name = 'DescriptorValidationError'; }
}

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o as object)) deepFreeze(v); }
  return o;
}

/** Validates and seals. A descriptor that already carries a profileHash must still match it (edited sealed plans are rejected). */
export function sealDescriptor(input: unknown, opts: { knownAcceptanceIds?: Iterable<string> } = {}): SealedDescriptor {
  const v = validateDescriptor(input, opts);
  if (!v.ok || !v.descriptor) throw new DescriptorValidationError(v.errors);
  const hash = computeProfileHash(v.descriptor);
  if (v.descriptor.profileHash && v.descriptor.profileHash !== hash) {
    throw new DescriptorValidationError([{ code: 'SEAL_MISMATCH', message: `profileHash mismatch: descriptor was modified after sealing (expected ${v.descriptor.profileHash}, got ${hash})` }]);
  }
  return deepFreeze(structuredClone({ ...v.descriptor, profileHash: hash }));
}

export function isSealIntact(desc: WorkflowDescriptor): boolean {
  if (!desc.profileHash) return false;
  const parsed = WorkflowDescriptor.safeParse(desc);
  return parsed.success && computeProfileHash(parsed.data) === desc.profileHash;
}
