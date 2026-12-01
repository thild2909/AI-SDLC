/**
 * Server-side diff between two architecture versions (pure, deterministic). Elements are matched by id; a matched
 * element is "changed" when its canonical JSON differs, with the list of changed top-level fields (and attribute keys).
 * Diagrams are matched by key; a diagram whose kind changed is reported as removed + added.
 */
import { canonicalJson } from '../common/util.js';
import type { DiagramEdge, DiagramKind, DiagramModel, DiagramNode } from './model.js';

export interface ElementChange<T> { id: string; before: T; after: T; fields: string[] }
export interface ElementDiff<T> { added: T[]; removed: T[]; changed: Array<ElementChange<T>>; unchanged: number }
export interface ModelDiff { nodes: ElementDiff<DiagramNode>; edges: ElementDiff<DiagramEdge>; attributesChanged: string[] }
export interface DiffCounts { added: number; removed: number; changed: number }

export interface DiagramSide { key: string; kind: DiagramKind; title: string; model: DiagramModel; modelHash?: string }
export interface DiagramDiff {
  key: string; status: 'added' | 'removed' | 'changed' | 'unchanged'; kind: DiagramKind; title: string;
  titleChanged: boolean; diff: ModelDiff; counts: { nodes: DiffCounts; edges: DiffCounts };
}
export interface VersionDiff {
  from: number; to: number; summaryChanged: boolean; diagrams: DiagramDiff[];
  totals: { diagrams: DiffCounts; nodes: DiffCounts; edges: DiffCounts }; identical: boolean;
}

function changedFields(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    if (k === 'attributes') {
      const aa = (a.attributes ?? {}) as Record<string, unknown>; const ba = (b.attributes ?? {}) as Record<string, unknown>;
      for (const ak of [...new Set([...Object.keys(aa), ...Object.keys(ba)])].sort()) if (canonicalJson(aa[ak]) !== canonicalJson(ba[ak])) out.push(`attributes.${ak}`);
    } else if (canonicalJson(a[k]) !== canonicalJson(b[k])) out.push(k);
  }
  return out;
}

export function diffElements<T extends { id: string }>(before: readonly T[], after: readonly T[]): ElementDiff<T> {
  const a = new Map(before.map((x) => [x.id, x])); const b = new Map(after.map((x) => [x.id, x]));
  const added = after.filter((x) => !a.has(x.id)).sort((x, y) => x.id.localeCompare(y.id));
  const removed = before.filter((x) => !b.has(x.id)).sort((x, y) => x.id.localeCompare(y.id));
  const changed: Array<ElementChange<T>> = [];
  let unchanged = 0;
  for (const [id, x] of [...a.entries()].sort(([p], [q]) => p.localeCompare(q))) {
    const y = b.get(id);
    if (!y) continue;
    if (canonicalJson(x) === canonicalJson(y)) { unchanged++; continue; }
    changed.push({ id, before: x, after: y, fields: changedFields(x as unknown as Record<string, unknown>, y as unknown as Record<string, unknown>) });
  }
  return { added, removed, changed, unchanged };
}

const EMPTY: DiagramModel = { nodes: [], edges: [], attributes: {} };

export function diffModels(before: DiagramModel | null, after: DiagramModel | null): ModelDiff {
  const a = before ?? EMPTY; const b = after ?? EMPTY;
  const attributesChanged = [...new Set([...Object.keys(a.attributes ?? {}), ...Object.keys(b.attributes ?? {})])].sort()
    .filter((k) => canonicalJson(a.attributes?.[k]) !== canonicalJson(b.attributes?.[k]));
  return { nodes: diffElements(a.nodes, b.nodes), edges: diffElements(a.edges, b.edges), attributesChanged };
}

const counts = <T>(d: ElementDiff<T>): DiffCounts => ({ added: d.added.length, removed: d.removed.length, changed: d.changed.length });
const add = (x: DiffCounts, y: DiffCounts): DiffCounts => ({ added: x.added + y.added, removed: x.removed + y.removed, changed: x.changed + y.changed });

export function diffVersions(
  from: { version: number; summary: string; diagrams: readonly DiagramSide[] },
  to: { version: number; summary: string; diagrams: readonly DiagramSide[] },
): VersionDiff {
  const a = new Map(from.diagrams.map((d) => [d.key, d])); const b = new Map(to.diagrams.map((d) => [d.key, d]));
  const keys: string[] = [...to.diagrams.map((d) => d.key), ...from.diagrams.map((d) => d.key).filter((k) => !b.has(k))];
  const out: DiagramDiff[] = [];
  const mk = (key: string, status: DiagramDiff['status'], side: DiagramSide, before: DiagramModel | null, after: DiagramModel | null, titleChanged = false): DiagramDiff => {
    const diff = diffModels(before, after);
    return { key, status, kind: side.kind, title: side.title, titleChanged, diff, counts: { nodes: counts(diff.nodes), edges: counts(diff.edges) } };
  };
  for (const key of keys) {
    const x = a.get(key); const y = b.get(key);
    if (x && y && x.kind !== y.kind) { out.push(mk(key, 'removed', x, x.model, null)); out.push(mk(key, 'added', y, null, y.model)); continue; }
    if (!x && y) { out.push(mk(key, 'added', y, null, y.model)); continue; }
    if (x && !y) { out.push(mk(key, 'removed', x, x.model, null)); continue; }
    const d = mk(key, 'unchanged', y!, x!.model, y!.model, x!.title !== y!.title);
    const touched = d.counts.nodes.added + d.counts.nodes.removed + d.counts.nodes.changed + d.counts.edges.added + d.counts.edges.removed + d.counts.edges.changed + d.diff.attributesChanged.length;
    d.status = touched || d.titleChanged ? 'changed' : 'unchanged';
    out.push(d);
  }
  const zero: DiffCounts = { added: 0, removed: 0, changed: 0 };
  const totals = out.reduce((t, d) => ({
    diagrams: add(t.diagrams, { added: d.status === 'added' ? 1 : 0, removed: d.status === 'removed' ? 1 : 0, changed: d.status === 'changed' ? 1 : 0 }),
    nodes: add(t.nodes, d.counts.nodes), edges: add(t.edges, d.counts.edges),
  }), { diagrams: zero, nodes: zero, edges: zero });
  const summaryChanged = from.summary !== to.summary;
  const identical = !summaryChanged && out.every((d) => d.status === 'unchanged');
  return { from: from.version, to: to.version, summaryChanged, diagrams: out, totals, identical };
}
