import { describe, expect, it } from 'vitest';
import {
  adrActions, archStatusKey, defaultDiffPair, diffMarks, diffSummary, edgesOf, layoutDiagram, nodeLines, nodeStyle, parseList, searchNodes, type DiagramModel,
} from '../lib/architecture';

const n = (id: string, extra: Partial<DiagramModel['nodes'][number]> = {}) => ({ id, label: id, type: 'container', attributes: {}, tags: [], ...extra });
const e = (from: string, to: string, extra: Partial<DiagramModel['edges'][number]> = {}) => ({ id: `${from}->${to}`, from, to, attributes: {}, ...extra });

describe('layoutDiagram (graph kinds)', () => {
  const model: DiagramModel = { nodes: [n('console'), n('platform'), n('ai'), n('pg', { type: 'database' })], edges: [e('console', 'platform'), e('platform', 'ai'), e('platform', 'pg')] };
  it('places nodes left → right by dependency and routes edges between box sides', () => {
    const l = layoutDiagram('c4_container', model);
    const x = Object.fromEntries(l.nodes.map((v) => [v.id, v.x]));
    expect(x.console).toBeLessThan(x.platform!);
    expect(x.platform).toBeLessThan(x.ai!);
    expect(x.ai).toBe(x.pg);
    expect(l.edges).toHaveLength(3);
    expect(l.edges[0]!.path).toMatch(/^M\d+(\.\d+)?,\d+(\.\d+)? C/);
    expect(l.width).toBeGreaterThan(0);
    expect(layoutDiagram('c4_container', model)).toEqual(l); // deterministic
  });
  it('lays ERD parents (FK targets) to the left, sizes tables by their columns and wraps tall layers', () => {
    const tables: DiagramModel = {
      nodes: [n('table:core.tenants', { type: 'table', attributes: { columns: [{ name: 'tenant_id', type: 'text', pk: true }] } }),
        ...Array.from({ length: 12 }, (_, i) => n(`table:x.t${i}`, { type: 'table', attributes: { columns: [{ name: 'id', pk: true }, { name: 'tenant_id', type: 'text' }] } }))],
      edges: Array.from({ length: 12 }, (_, i) => e(`table:x.t${i}`, 'table:core.tenants', { type: 'fk', id: `fk${i}` })),
    };
    const l = layoutDiagram('erd', tables, { maxPerColumn: 5 });
    const root = l.nodes.find((v) => v.id === 'table:core.tenants')!;
    const children = l.nodes.filter((v) => v.id !== root.id);
    expect(children.every((c) => c.x > root.x)).toBe(true);
    expect(new Set(children.map((c) => c.x)).size).toBe(3); // 12 children / 5 per column
    expect(children[0]!.h).toBeGreaterThan(root.h);
    expect(nodeLines(children[0]!.node, 'erd')).toEqual(['PK id', 'tenant_id text']);
  });
  it('skips edges to unknown nodes, truncates huge models and reports how many nodes were cut', () => {
    const l = layoutDiagram('c4_context', { nodes: [n('a'), n('b'), n('c')], edges: [e('a', 'ghost'), e('a', 'b')] }, { maxNodes: 2 });
    expect(l.nodes.map((v) => v.id)).toEqual(['a', 'b']);
    expect(l.edges.map((v) => v.id)).toEqual(['a->b']);
    expect(l.truncated).toBe(1);
  });
  it('summarises long attribute lists inside a node box', () => {
    const svc = n('svc', { type: 'service', attributes: { rpcs: Array.from({ length: 12 }, (_, i) => ({ name: `Rpc${i}` })) } });
    const lines = nodeLines(svc, 'api', 8);
    expect(lines).toHaveLength(8);
    expect(lines[7]).toBe('… +5 more');
    expect(nodeLines(n('x', { technology: 'Go' }), 'c4_container')).toEqual(['[Go]']);
  });
});

describe('layoutDiagram (sequence)', () => {
  it('draws participants as lifelines and messages in order (replies dashed, self-calls looped)', () => {
    const l = layoutDiagram('sequence', {
      nodes: [n('u', { type: 'person' }), n('api', { type: 'participant' })],
      edges: [e('api', 'u', { id: 'm3', order: 3, type: 'reply', label: 'ok' }), e('u', 'api', { id: 'm1', order: 1, label: 'POST' }), e('api', 'api', { id: 'm2', order: 2, label: 'validate' })],
    });
    expect(l.lifelines).toHaveLength(2);
    expect(l.edges.map((x) => x.id)).toEqual(['m1', 'm2', 'm3']);
    expect(l.edges[0]!.label).toBe('1. POST');
    expect(l.edges[1]!.path).toContain('h40');
    expect(l.edges[2]!.dashed).toBe(true);
    expect(l.edges[0]!.labelY).toBeLessThan(l.edges[1]!.labelY);
  });
});

describe('diff overlays', () => {
  const diff = { nodes: { added: [{ id: 'ai' }], removed: [{ id: 'guard' }], changed: [{ id: 'platform', fields: ['technology'] }] }, edges: { added: [{ id: 'p->ai' }], removed: [{ id: 'p->guard' }], changed: [] } };
  it('marks removed red in "before" and added green in "after"; changed in both', () => {
    const m = diffMarks(diff);
    expect(m.before.nodes).toEqual({ platform: 'changed', guard: 'removed' });
    expect(m.after.nodes).toEqual({ platform: 'changed', ai: 'added' });
    expect(m.after.edges).toEqual({ 'p->ai': 'added' });
    const before = layoutDiagram('c4_container', { nodes: [n('platform'), n('guard')], edges: [e('platform', 'guard', { id: 'p->guard' })] }, { marks: m.before });
    expect(before.nodes.find((x) => x.id === 'guard')!.mark).toBe('removed');
    expect(before.edges[0]!.mark).toBe('removed');
    expect(diffSummary({ nodes: { added: 1, removed: 1, changed: 1 }, edges: { added: 1, removed: 1, changed: 0 } })).toBe('+1 / −1 / ~1 nodes · +1 / −1 / ~0 edges');
  });
  it('picks a sensible default version pair', () => {
    expect(defaultDiffPair([1], 1)).toBeNull();
    expect(defaultDiffPair([3, 1, 2], null)).toEqual({ from: 2, to: 3 });
    expect(defaultDiffPair([1, 2, 3], 2)).toEqual({ from: 1, to: 2 });
    expect(defaultDiffPair([1, 2, 3], 1)).toEqual({ from: 2, to: 3 });
  });
});

describe('side panel + ADR helpers', () => {
  it('lists incoming / outgoing edges with labels and searches nodes', () => {
    const m: DiagramModel = { nodes: [n('a', { label: 'Console', technology: 'Next.js' }), n('b', { label: 'Platform' })], edges: [e('a', 'b', { label: 'tRPC' })] };
    expect(edgesOf(m, 'b')).toEqual({ outgoing: [], incoming: [{ id: 'a->b', other: 'a', otherLabel: 'Console', label: 'tRPC' }] });
    expect(searchNodes(m, 'next')).toEqual(['a']);
    expect(searchNodes(m, '  ')).toEqual([]);
    expect(nodeStyle(n('x', { type: 'external_system' })).dashed).toBe(true);
    expect(nodeStyle(n('x', { type: 'database' })).rx).toBeGreaterThan(nodeStyle(n('y')).rx);
  });
  it('mirrors the platform ADR rules (UI hints only)', () => {
    const proposed = { status: 'proposed' as const, pendingApprovalId: null, decision: 'Use RLS' };
    expect(adrActions(proposed, { canWrite: true, canApprove: false })).toMatchObject({ edit: true, requestAcceptance: false, deprecate: false });
    expect(adrActions(proposed, { canWrite: true, canApprove: true })).toMatchObject({ requestAcceptance: true, deprecate: true });
    expect(adrActions({ ...proposed, decision: ' ' }, { canWrite: true, canApprove: true }).requestAcceptance).toBe(false);
    expect(adrActions({ ...proposed, pendingApprovalId: 'ap_1' }, { canWrite: true, canApprove: true })).toMatchObject({ edit: false, requestAcceptance: false, awaitingApproval: true });
    expect(adrActions({ ...proposed, status: 'accepted' }, { canWrite: true, canApprove: false })).toMatchObject({ edit: false, supersede: true, deprecate: false });
    expect(adrActions({ ...proposed, status: 'superseded' }, { canWrite: true, canApprove: true })).toMatchObject({ edit: false, deprecate: false, supersede: false });
    expect(['accepted', 'current', 'proposed', 'pending_approval', 'deprecated', 'rejected'].map(archStatusKey)).toEqual(['approved', 'approved', 'draft', 'awaiting_approval', 'cancelled', 'rejected']);
    expect(parseList('a, b\nb ,, c')).toEqual(['a', 'b', 'c']);
  });
});
