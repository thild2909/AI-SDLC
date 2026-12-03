import { describe, expect, it } from 'vitest';
import { taskGates } from '../src/evidence/gates.js';
import { itemReadiness } from '../src/deployments/rules.js';
import { methodProofLevel } from '../src/evidence/core.js';
import { checkMethod } from '../src/evidence/evidence.service.js';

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

describe('no-diff roles and empty gate sets (orchestrator RoleTaskGates, wil-read-only-task-gates v3)', () => {
  it('reviewer / security / verifier skip G4/GD (they commit no diff)', () => {
    for (const role of ['reviewer', 'security', 'verifier']) expect(taskGates('T3', role)).toEqual(['G1', 'G2', 'G3']);
    expect(taskGates('T3', 'developer')).toEqual(['G1', 'G2', 'G3', 'G4', 'GD']);
  });
  it('a read-only role at T0 is bound to G1, never to an empty set', () => {
    expect(taskGates('T0', 'architect')).toEqual(['G1']);
    expect(taskGates('T0', 'developer')).toEqual(['G2']);
  });
});

describe('design-stage threat model (security T-threat*) is a read-only design task', () => {
  it('binds only G1: it runs before any builder, so no code or AC test exists to lint / prove', () => {
    expect(taskGates('T1', 'security', 'T-threat')).toEqual(['G1']);
    expect(taskGates('T3', 'security', 'T-threat-2')).toEqual(['G1']);
    expect(taskGates('T0', 'security', 'T-threat')).toEqual(['G1']);
  });
  it('the post-implementation security review keeps the no-diff gates', () => {
    expect(taskGates('T1', 'security', 'T-secreview')).toEqual(['G1', 'G2', 'G3']);
    expect(taskGates('T1', 'developer', 'T-threat')).toEqual(['G1', 'G2', 'G3']);
  });
  it('release readiness accepts a threat model completed on G1', () => {
    const r = itemReadiness({ workItemId: 'wi_1', title: 't', tier: 'T1', status: 'releasing', tasks: [
      { taskId: 't_t', nodeId: 'T-threat', status: 'completed', role: 'security', latestGates: { G1: { status: 'passed' } } },
    ] });
    expect(r).toEqual({ gatesPassed: true, reasons: [] });
  });
});

describe('docs role: documents are proven by the documentation checks, not code gates', () => {
  it('drops G2/G4/GD (nothing to lint or scan), keeps G1 and G3', () => {
    expect(taskGates('T1', 'docs', 'T-01-docs')).toEqual(['G1', 'G3']);
    expect(taskGates('T2', 'docs', 'T-docs')).toEqual(['G1', 'G3']);
  });
  it('docs:<AC> checks are docs_check evidence at proof level P2', () => {
    expect(checkMethod('docs:AC-1')).toBe('docs_check');
    expect(methodProofLevel('docs_check')).toBe('P2');
  });
});
