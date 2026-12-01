import { describe, expect, it } from 'vitest';
import { layoutDag } from '../lib/dag';

describe('layoutDag', () => {
  it('assigns longest-path layers and orders deterministically', () => {
    const l = layoutDag([
      { id: 'spec' }, { id: 'api', dependsOn: ['spec'] }, { id: 'ui', dependsOn: ['spec'] },
      { id: 'tests', dependsOn: ['api'] }, { id: 'verify', dependsOn: ['tests', 'ui'] },
    ]);
    const layer = Object.fromEntries(l.nodes.map((n) => [n.id, n.layer]));
    expect(layer).toEqual({ spec: 0, api: 1, ui: 1, tests: 2, verify: 3 });
    expect(l.cycle).toEqual([]);
    expect(l.edges).toHaveLength(5);
    expect(l.nodes.find((n) => n.id === 'api')!.order).toBe(0);
    expect(l.width).toBeGreaterThan(0);
    // same input → same output
    expect(layoutDag([{ id: 'b' }, { id: 'a' }])).toEqual(layoutDag([{ id: 'b' }, { id: 'a' }]));
  });
  it('merges explicit edges with dependsOn and ignores unknown endpoints', () => {
    const l = layoutDag([{ id: 'a' }, { id: 'b' }], [{ from: 'a', to: 'b', kind: 'conditional' }, { from: 'a', to: 'zzz' }]);
    expect(l.edges).toEqual([expect.objectContaining({ from: 'a', to: 'b', kind: 'conditional' })]);
    expect(l.nodes.find((n) => n.id === 'b')!.layer).toBe(1);
  });
  it('reports missing deps and cycles instead of hiding them', () => {
    const l = layoutDag([{ id: 'a', dependsOn: ['ghost'] }, { id: 'x', dependsOn: ['y'] }, { id: 'y', dependsOn: ['x'] }]);
    expect(l.missingDeps).toEqual([{ node: 'a', dep: 'ghost' }]);
    expect(l.cycle).toEqual(['x', 'y']);
    expect(l.nodes.find((n) => n.id === 'x')!.layer).toBe(1);
  });
  it('vertically centres short layers', () => {
    const l = layoutDag([{ id: 'r' }, { id: 'c1', dependsOn: ['r'] }, { id: 'c2', dependsOn: ['r'] }], [], { nodeHeight: 40, gapY: 20, pad: 0 });
    expect(l.nodes.find((n) => n.id === 'r')!.y).toBe(30);
    expect(l.height).toBe(100);
  });
});
