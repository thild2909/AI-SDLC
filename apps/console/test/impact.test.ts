import { describe, expect, it } from 'vitest';
import { buildDesignCodeGraph, buildImpactGraph, shortKey, unlinkedDesigns, type DesignCodeView, type ImpactReport } from '../lib/impact';

const empty = { components: [], services: [], modules: [], endpoints: [], data: [], workItems: [], tests: [] };

describe('impact graph', () => {
  const r: ImpactReport = {
    workItemId: 'S1', projectId: 'p1', basis: 'graph', reason: null, graphBlastRadius: 'medium', analyzedAt: 't', affected: empty,
    seeds: [
      { kind: 'work_item', key: 'work_item:S1', label: 'story', found: true },
      { kind: 'component', key: 'github.com/acme/shop#payments', label: 'Payments', found: true },
      { kind: 'module', key: 'github.com/acme/shop:src/a.ts', label: 'src/a.ts', found: false },
    ],
    hits: [
      { kind: 'work_item', key: 'work_item:F1', depth: 1, state: 'open', via: 'work_item:S1' },
      { kind: 'service', key: 'svc:checkout', depth: 2, state: null, via: 'github.com/acme/shop#payments' },
      { kind: 'module', key: 'github.com/acme/shop:test/a.test.ts', depth: 1, state: null, via: 'github.com/acme/shop#payments' },
    ],
  };

  it('draws change → seeds → dependents, links work items, marks unknown seeds dashed', () => {
    const g = buildImpactGraph(r);
    expect(g.nodes.map((n) => n.id).sort()).toEqual([
      'change', 'h:module:github.com/acme/shop:test/a.test.ts', 'h:service:svc:checkout', 'h:work_item:work_item:F1',
      's:github.com/acme/shop#payments', 's:github.com/acme/shop:src/a.ts',
    ]);
    expect(g.nodes.find((n) => n.id === 'h:work_item:work_item:F1')).toMatchObject({ kind: 'work', title: 'F1', href: '/work/F1' });
    expect(g.nodes.find((n) => n.id === 'h:module:github.com/acme/shop:test/a.test.ts')!.kind).toBe('test');
    expect(g.edges.find((e) => e.to === 's:github.com/acme/shop:src/a.ts')!.dashed).toBe(true);
    expect(g.edges.find((e) => e.to === 'h:work_item:work_item:F1')!.from).toBe('change');
    expect(g.edges.find((e) => e.to === 'h:service:svc:checkout')!.from).toBe('s:github.com/acme/shop#payments');
    expect(g.counts).toMatchObject({ work: 2, component: 1, module: 1, service: 1, test: 1 });
    expect(g.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
  });

  it('bounds the number of dependents drawn', () => {
    const many = { ...r, hits: Array.from({ length: 10 }, (_, i) => ({ kind: 'module', key: `r:src/m${i}.ts`, depth: 1, state: null, via: 'work_item:S1' })) };
    const g = buildImpactGraph(many, { max: 4 });
    expect(g.truncated).toBe(6);
    expect(g.nodes.filter((n) => n.id.startsWith('h:'))).toHaveLength(4);
  });

  it('short keys', () => {
    expect(shortKey('work_item:S1')).toBe('S1');
    expect(shortKey('github.com/acme/shop#payments')).toBe('payments');
    expect(shortKey('github.com/acme/shop:src/a.ts')).toBe('src/a.ts');
    expect(shortKey('svc:checkout')).toBe('svc:checkout');
  });
});

describe('design → code graph', () => {
  const v: DesignCodeView = {
    workItemId: 'S1',
    designs: [
      { evidenceId: 'ev_a', taskId: 't1', role: 'architect', schema: 'design-note@1', title: 'API design', ownershipPaths: ['src/**'], createdAt: 't' },
      { evidenceId: 'ev_b', taskId: 't2', role: 'designer', schema: 'ui-spec@1', title: 'Screens', ownershipPaths: ['web/**'], createdAt: 't' },
    ],
    changes: [{ ref: 'r@abc', repo: 'r', sha: 'abc', number: 7, url: 'https://x/7', mergedAt: 't', files: ['src/a.ts', 'src/a.test.ts'] }],
    links: [{ designEvidenceId: 'ev_a', changeRef: 'r@abc', basis: 'ownership', files: ['src/a.ts', 'src/a.test.ts'] }],
    modules: [{ changeRef: 'r@abc', path: 'src/a.ts', components: ['Payments'] }, { changeRef: 'r@abc', path: 'src/a.test.ts', components: [] }],
  };

  it('work item → designs → PR → files → components', () => {
    const g = buildDesignCodeGraph(v);
    const e = (from: string, to: string) => g.edges.find((x) => x.from === from && x.to === to);
    expect(e('work', 'd:ev_a')).toBeTruthy();
    expect(e('d:ev_a', 'c:r@abc')).toMatchObject({ label: 'implements (2 owned files)', dashed: false });
    expect(e('d:ev_b', 'c:r@abc')).toBeUndefined();
    expect(e('c:r@abc', 'm:src/a.ts')).toBeTruthy();
    expect(e('m:src/a.ts', 'k:Payments')).toBeTruthy();
    expect(g.nodes.find((n) => n.id === 'm:src/a.test.ts')!.kind).toBe('test');
    expect(g.nodes.find((n) => n.id === 'c:r@abc')).toMatchObject({ title: 'PR #7', href: 'https://x/7' });
    expect(unlinkedDesigns(v).map((d) => d.evidenceId)).toEqual(['ev_b']);
  });

  it('a change with no linked design hangs off the work item (dashed)', () => {
    const g = buildDesignCodeGraph({ ...v, links: [] });
    expect(g.edges.find((x) => x.from === 'work' && x.to === 'c:r@abc')).toMatchObject({ dashed: true, label: 'merged' });
  });
});
