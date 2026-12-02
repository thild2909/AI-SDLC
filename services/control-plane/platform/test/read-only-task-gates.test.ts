import { describe, expect, it } from 'vitest';
import { taskGates } from '../src/evidence/gates.js';
import { itemReadiness } from '../src/deployments/rules.js';

describe('read-only roles skip G2/G3 (they cannot run checks)', () => {
  it('taskGates', () => {
    expect(taskGates('T1', 'architect')).toEqual(['G1']);
    expect(taskGates('T1', 'developer')).toEqual(['G1', 'G2', 'G3']);
    expect(taskGates('T1')).toEqual(['G1', 'G2', 'G3']);
  });
  it('release readiness accepts an architect task completed on G1', () => {
    const r = itemReadiness({ workItemId: 'wi_1', title: 't', tier: 'T1', status: 'releasing', tasks: [
      { taskId: 't_a', status: 'completed', role: 'architect', latestGates: { G1: { status: 'passed' } } },
      { taskId: 't_d', status: 'completed', role: 'developer', latestGates: { G1: { status: 'passed' }, G2: { status: 'passed' }, G3: { status: 'passed' } } },
    ] });
    expect(r).toEqual({ gatesPassed: true, reasons: [] });
  });
});
