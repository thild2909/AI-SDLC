import { describe, expect, it } from 'vitest';
import { buildExecutionChain, toolCallsWithoutDecision } from '../lib/audit';
import { buildPlanGraph, fitLabel } from '../lib/dag';
import { buildCoverageView, buildGateRows, buildProofMatrix, requiredGatesFor, shortAcId, sortUnknowns, traceabilitySummary } from '../lib/evidence';

describe('plan graph', () => {
  const nodes = [
    { id: 'arch', title: 'Contract', kind: 'agent', role: 'architect', sideEffectClass: 'SE0' },
    { id: 'api', title: 'API', dependsOn: ['arch'], role: 'developer', sideEffectClass: 'SE2' },
    { id: 'qa', title: 'QA', dependsOn: ['arch'] },
    { id: 'verify', title: 'Verify', kind: 'verification', dependsOn: ['api', 'qa'] },
  ];
  it('joins node status and defaults nodes without tasks to planned', () => {
    const g = buildPlanGraph(nodes, [], { arch: { taskId: 't1', status: 'completed', verificationStatus: 'verified' }, api: { taskId: 't2', status: 'running', verificationStatus: 'unverified' } });
    const by = Object.fromEntries(g.nodes.map((n) => [n.id, n]));
    expect(by.arch).toMatchObject({ status: 'completed', taskId: 't1', layer: 0, role: 'architect' });
    expect(by.api).toMatchObject({ status: 'running', layer: 1 });
    expect(by.qa).toMatchObject({ status: 'planned', taskId: null, kind: 'agent', role: null });
    expect(by.verify!.layer).toBe(2);
    expect(g.counts).toEqual({ completed: 1, running: 1, planned: 2 });
    expect(g.edges).toHaveLength(4);
  });
  it('fits labels', () => {
    expect(fitLabel('short', 10)).toBe('short');
    expect(fitLabel('a very long task title', 10)).toBe('a very lo…');
  });
});

describe('AC × proof matrix and gates', () => {
  it('an AC at P0 has no met cells; required level is marked', () => {
    const m = buildProofMatrix([
      { id: 'AC-1', required: true, result: 'passed', proofLevel: 'P3', requiredProofLevel: 'P2', evidenceIds: ['e1'], unknowns: [], reasons: [] },
      { id: 'AC-2', required: true, result: 'unexamined', proofLevel: 'P0', requiredProofLevel: 'P2', evidenceIds: [], unknowns: ['u1'], reasons: ['no proof'] },
    ]);
    expect(m.passed).toBe(1);
    expect(m.rows[0]!.cells.map((c) => c.state)).toEqual(['met', 'met', 'met', 'met', 'beyond']);
    expect(m.rows[1]!.cells.map((c) => c.state)).toEqual(['gap', 'gap', 'gap', 'beyond', 'beyond']);
    expect(m.rows[1]!.cells.find((c) => c.isRequired)!.level).toBe('P2');
  });
  it('tier gates: T2 requires G1–G5 + GD; missing required gates are `missing`', () => {
    expect(requiredGatesFor('T2')).toEqual(['G1', 'G2', 'G3', 'G4', 'G5', 'GD']);
    expect(requiredGatesFor('unknown')).toHaveLength(8);
    const rows = buildGateRows({ G2: { status: 'passed', evidenceIds: ['e'] } }, requiredGatesFor('T1'));
    expect(rows.find((r) => r.gate === 'G2')!.status).toBe('passed');
    expect(rows.find((r) => r.gate === 'G3')!.status).toBe('missing');
    expect(rows.find((r) => r.gate === 'G6')!.status).toBe('not_required');
  });
  it('coverage turns absent cells into explicit unexamined', () => {
    const v = buildCoverageView({ methods: ['unit_test'], rows: [{ acId: 's:AC-1', cells: { unit_test: 'passed' }, declared: ['unit_test', 'e2e'] }] });
    expect(v.methods).toEqual(['e2e', 'unit_test']);
    expect(v.rows[0]!.cells).toEqual([{ method: 'e2e', outcome: 'unexamined', declared: true }, { method: 'unit_test', outcome: 'passed', declared: true }]);
    expect(v).toMatchObject({ unexamined: 1, unexaminedDeclared: 1, passedDeclared: 1, declared: 2 });
  });
  it('unknowns sort blocking first; traceability summary', () => {
    const us = sortUnknowns([
      { unknownId: 'u1', question: 'a', severity: 'low', status: 'open' },
      { unknownId: 'u2', question: 'b', severity: 'high', status: 'resolved' },
      { unknownId: 'u3', question: 'c', severity: 'medium', status: 'open' },
    ]);
    expect(us.map((u) => [u.unknownId, u.blocking])).toEqual([['u3', true], ['u2', false], ['u1', false]]);
    expect(shortAcId('spec_1:AC-2')).toBe('AC-2');
    expect(shortAcId('AC-2')).toBe('AC-2');
    expect(traceabilitySummary([
      { acId: 'a', tasks: [], commits: [], tests: ['t'], evidenceIds: [], approvals: [], releases: [], unexamined: false },
      { acId: 'b', tasks: [], commits: [], tests: [], evidenceIds: [], approvals: ['ap'], releases: [], unexamined: true },
    ])).toEqual({ total: 2, unexamined: 1, withTests: 1, withApprovals: 1 });
  });
});

describe('execution chain reconstruction', () => {
  const r = {
    events: [{ seq: 2, eventId: 'e2', eventType: 'task.state_changed', actor: 'orchestrator', occurredAt: '2026-01-01T00:00:02Z', entryHash: 'abcdef0123456789' }, { seq: 1, eventId: 'e1', eventType: 'task.created', actor: 'system', occurredAt: '2026-01-01T00:00:00Z' }],
    agentRuns: [{ agentRunId: 'r1', adapter: 'claude-code', model: 'm', status: 'ready_for_verification', startedAt: '2026-01-01T00:00:01Z', endedAt: null, usd: 0.5 }],
    policyDecisions: [{ decisionId: 'd1', phase: 'TOOL_CALL', verdict: 'allow', decidedBy: 'rule', resource: 'fs.write', reason: null, createdAt: '2026-01-01T00:00:01Z' }],
    toolCalls: [{ toolCallId: 'tc1', capability: 'fs.write', status: 'ok', sideEffectClass: 'SE1', errorCode: null, createdAt: '2026-01-01T00:00:01Z', policyDecisionId: 'd1' }, { toolCallId: 'tc2', capability: 'shell', status: 'failed', sideEffectClass: 'SE2', errorCode: 'TIMEOUT', createdAt: '2026-01-01T00:00:03Z', policyDecisionId: null }],
    checkpoints: [{ checkpointId: 'c1', kind: 'auto', sequence: 1, createdAt: '2026-01-01T00:00:04Z' }],
  };
  it('merges all sources chronologically with a stable order for ties (run → policy → tool)', () => {
    const c = buildExecutionChain(r);
    expect(c.map((x) => x.key)).toEqual(['ev:e1', 'run:r1', 'pd:d1', 'tc:tc1', 'ev:e2', 'tc:tc2', 'cp:c1']);
    expect(c[1]!.detail).toContain('open');
    expect(c[4]!.detail).toContain('#abcdef0123');
    expect(c[5]!.detail).toContain('TIMEOUT');
  });
  it('flags tool calls with no policy decision', () => {
    expect(toolCallsWithoutDecision(r)).toEqual(['tc2']);
  });
});
