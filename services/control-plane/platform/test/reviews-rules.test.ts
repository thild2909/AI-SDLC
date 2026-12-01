import { describe, expect, it } from 'vitest';
import { approvalRequirement, assertMayDecide, evaluateApproval, type DecisionFact } from '../src/reviews/rules.js';

let n = 0;
const d = (reviewer: string, decision: DecisionFact['decision'], o: Partial<DecisionFact> = {}): DecisionFact => ({
  reviewer, reviewerKind: 'human', reviewerRoles: ['approver'], decision, revision: 1, createdAt: `2026-12-01T00:00:${String(n++ % 60).padStart(2, '0')}.000Z`, ...o,
});
const base = { decision: 'approve' as const, reviewerKind: 'human' as const, reviewerRoles: ['approver'], author: 'agent:developer', tier: 'T2' as const, status: 'open' };

describe('approval requirement by risk tier', () => {
  it('T0–T1: one approval; T2: one human approver; T3+: two distinct approvers (2-person rule)', () => {
    expect(approvalRequirement('T0')).toEqual({ approvals: 1, humanApproverRole: false, twoPerson: false });
    expect(approvalRequirement('T1')).toEqual({ approvals: 1, humanApproverRole: false, twoPerson: false });
    expect(approvalRequirement('T2')).toEqual({ approvals: 1, humanApproverRole: true, twoPerson: false });
    expect(approvalRequirement('T3')).toEqual({ approvals: 2, humanApproverRole: true, twoPerson: true });
    expect(approvalRequirement('T4')).toEqual({ approvals: 2, humanApproverRole: true, twoPerson: true });
  });
});

describe('who may approve', () => {
  it('an agent can never approve (any tier) but may comment or request changes', () => {
    for (const tier of ['T0', 'T1', 'T2', 'T3', 'T4'] as const) expect(() => assertMayDecide({ ...base, tier, reviewer: 'agent:reviewer', reviewerKind: 'agent', reviewerRoles: ['admin'] })).toThrow(/agent can never approve/);
    expect(() => assertMayDecide({ ...base, decision: 'request_changes', reviewer: 'agent:reviewer', reviewerKind: 'agent', reviewerRoles: [] })).not.toThrow();
    expect(() => assertMayDecide({ ...base, decision: 'comment', reviewer: 'agent:reviewer', reviewerKind: 'agent', reviewerRoles: [] })).not.toThrow();
  });
  it('the author can never approve their own change, whatever the principal prefix', () => {
    expect(() => assertMayDecide({ ...base, reviewer: 'human:ann', author: 'human:ann' })).toThrow(/author cannot approve/);
    expect(() => assertMayDecide({ ...base, reviewer: 'human:Ann', author: 'user:ann' })).toThrow(/author cannot approve/);
    expect(() => assertMayDecide({ ...base, reviewer: 'human:bob', author: 'human:ann' })).not.toThrow();
  });
  it('T2+ needs an approver role; T0–T1 accept any reviewer', () => {
    expect(() => assertMayDecide({ ...base, reviewer: 'human:mia', reviewerRoles: ['member'] })).toThrow(/need an approver/);
    expect(() => assertMayDecide({ ...base, tier: 'T1', reviewer: 'human:mia', reviewerRoles: ['member'] })).not.toThrow();
    expect(() => assertMayDecide({ ...base, reviewer: 'human:lea', reviewerRoles: ['lead'] })).not.toThrow();
  });
  it('closed / merged change sets take no more decisions', () => {
    expect(() => assertMayDecide({ ...base, decision: 'comment', reviewer: 'human:bob', status: 'merged' })).toThrow(/merged/);
  });
});

describe('approval state', () => {
  const author = 'agent:developer';
  it('T3 needs two DISTINCT approvers: the same approver twice is one approval', () => {
    const one = evaluateApproval({ tier: 'T3', author, currentRevision: 1, decisions: [d('human:carl', 'approve'), d('human:carl', 'approve')] });
    expect(one).toMatchObject({ state: 'pending', approvers: ['human:carl'], missing: 1 });
    expect(one.reasons.join(' ')).toMatch(/2-person rule/);
    const two = evaluateApproval({ tier: 'T3', author, currentRevision: 1, decisions: [d('human:carl', 'approve'), d('user:dora', 'approve')] });
    expect(two).toMatchObject({ state: 'approved', missing: 0, approvers: ['human:carl', 'user:dora'] });
  });
  it('T2 is approved by one human approver; approvals on an older revision do not count', () => {
    expect(evaluateApproval({ tier: 'T2', author, currentRevision: 1, decisions: [d('human:carl', 'approve')] }).state).toBe('approved');
    const stale = evaluateApproval({ tier: 'T2', author, currentRevision: 2, decisions: [d('human:carl', 'approve')] });
    expect(stale).toMatchObject({ state: 'pending', approvers: [] });
    expect(stale.reasons.join(' ')).toMatch(/revision 1, current is 2/);
  });
  it('an outstanding request_changes blocks; the same reviewer approving later lifts it; comments never change a verdict', () => {
    const blocked = evaluateApproval({ tier: 'T1', author, currentRevision: 1, decisions: [d('human:carl', 'approve'), d('human:dora', 'request_changes')] });
    expect(blocked).toMatchObject({ state: 'changes_requested', changesRequestedBy: ['human:dora'] });
    const lifted = evaluateApproval({ tier: 'T1', author, currentRevision: 1, decisions: [d('human:dora', 'request_changes'), d('human:dora', 'comment'), d('human:dora', 'approve')] });
    expect(lifted.state).toBe('approved');
  });
  it('defence in depth: stored agent or self approvals are never counted', () => {
    const s = evaluateApproval({ tier: 'T1', author: 'human:ann', currentRevision: 1, decisions: [d('agent:reviewer', 'approve', { reviewerKind: 'agent' }), d('human:ann', 'approve')] });
    expect(s).toMatchObject({ state: 'pending', approvers: [] });
    expect(s.reasons).toEqual(expect.arrayContaining(['ignored approval by agent agent:reviewer', 'ignored self-approval by human:ann']));
  });
  it('T2 approval without an approver role is not counted', () => {
    expect(evaluateApproval({ tier: 'T2', author, currentRevision: 1, decisions: [d('human:mia', 'approve', { reviewerRoles: ['member'] })] }).state).toBe('pending');
  });
});
