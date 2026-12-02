import { describe, expect, it } from 'vitest';
import { buildLineageGraph, type LineageInput } from '../lib/lineage-graph';

const base: LineageInput = {
  workItem: {
    workItemId: 'wi_1', title: 'Login page', status: 'in_progress', kind: 'feature',
    tasks: [
      { taskId: 't_api', nodeId: 'api', title: 'Build API', role: 'developer', status: 'completed', verificationStatus: 'verified' },
      { taskId: 't_extra', nodeId: 'hotfix', title: 'Hotfix outside plan', role: 'developer', status: 'running' },
    ],
  },
  acceptanceCriteria: [{ acId: 'AC-1', statement: 'User can log in' }, { acId: 'AC-2', statement: 'Lockout after 5 tries' }],
  plan: {
    nodes: [
      { id: 'api', title: 'Build API', role: 'developer', acceptanceRefs: ['AC-1'] },
      { id: 'ui', title: 'Build UI', role: 'developer', dependsOn: ['api'], acceptanceRefs: ['AC-1', 'AC-9'] },
      { id: 'docs', title: 'Docs', role: 'docs' },
    ],
    edges: [{ from: 'api', to: 'ui', kind: 'fixed' }],
    nodeStatus: { api: { taskId: 't_api', status: 'completed', verificationStatus: 'verified' } },
  },
  traceability: [
    { acId: 'AC-1', tasks: ['t_api'], commits: ['abc123'], tests: ['login.spec'], evidenceIds: ['ev_1'], approvals: ['ap_1'], releases: ['rel_1'], unexamined: false },
    { acId: 'AC-2', tasks: [], commits: [], tests: [], evidenceIds: [], approvals: [], releases: [], unexamined: true },
    { acId: 'AC-3', tasks: [], commits: [], tests: [], evidenceIds: ['ev_2'], approvals: [], releases: [], unexamined: false },
  ],
};

const edgeSet = (g: ReturnType<typeof buildLineageGraph>) => g.edges.map((e) => `${e.from}>${e.to}:${e.kind}`);

describe('buildLineageGraph', () => {
  it('composes nodes of every kind and forward edges', () => {
    const g = buildLineageGraph(base);
    expect(g.counts).toEqual({ work: 1, ac: 3, task: 4, evidence: 2, approval: 1, release: 1 });
    const e = edgeSet(g);
    expect(e).toEqual(expect.arrayContaining([
      'work>ac:AC-1:specifies', 'work>ac:AC-3:specifies',
      'ac:AC-1>task:api:implements', 'ac:AC-1>task:ui:implements',
      'task:api>task:ui:depends',
      'work>task:docs:plans', 'work>task:hotfix:plans',
      'task:api>ev:ev_1:produced', 'task:api>appr:ap_1:approves', 'task:api>rel:rel_1:ships',
      'ac:AC-3>ev:ev_2:produced',
    ]));
    // unknown AC refs are ignored, duplicate plan edge + dependsOn collapse into one edge
    expect(e.filter((x) => x.startsWith('task:api>task:ui'))).toHaveLength(1);
    expect(e.some((x) => x.includes('AC-9'))).toBe(false);
    expect(g.cycle).toEqual([]);
  });

  it('carries status and detail for the side panel', () => {
    const g = buildLineageGraph(base);
    const at = (id: string) => g.nodes.find((n) => n.id === id)!;
    expect(at('task:api')).toMatchObject({ status: 'completed', detail: { taskId: 't_api', verificationStatus: 'verified' } });
    expect(at('task:ui')).toMatchObject({ status: 'planned', detail: { taskId: null } });
    expect(at('ac:AC-2')).toMatchObject({ status: 'unexamined', detail: { unexamined: true } });
    expect(at('ac:AC-1').detail).toMatchObject({ commits: ['abc123'], tests: ['login.spec'] });
    expect(at('ev:ev_1').detail.proves).toEqual(['AC-1']);
    expect(at('ac:AC-3').title).toBe('AC-3'); // known only from traceability
  });

  it('lays out work → ac → task → evidence left to right', () => {
    const g = buildLineageGraph(base);
    const layer = (id: string) => g.nodes.find((n) => n.id === id)!.layer;
    expect(layer('work')).toBe(0);
    expect(layer('ac:AC-1')).toBe(1);
    expect(layer('task:api')).toBe(2);
    expect(layer('task:ui')).toBe(3);
    expect(layer('ev:ev_1')).toBe(3);
  });

  it('works with only the work item', () => {
    const g = buildLineageGraph({ workItem: { workItemId: 'wi', title: 'x', status: 'draft' }, plan: null, traceability: null, acceptanceCriteria: null });
    expect(g.nodes.map((n) => n.id)).toEqual(['work']);
    expect(g.edges).toEqual([]);
  });

  it('hides kinds but keeps the root and full counts', () => {
    const g = buildLineageGraph(base, { hidden: new Set(['evidence', 'approval', 'release', 'work'] as const) });
    expect(g.nodes.some((n) => n.kind === 'evidence')).toBe(false);
    expect(g.nodes.some((n) => n.id === 'work')).toBe(true);
    expect(g.edges.every((e) => !e.to.startsWith('ev:'))).toBe(true);
    expect(g.counts.evidence).toBe(2);
  });
});
