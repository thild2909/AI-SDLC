import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/util.js';
import type { Principal } from '../src/common/tx.js';
import { CollectingEventSink } from '../src/events/sink.js';
import { InboxService, packageHash } from '../src/inbox/inbox.service.js';
import { InterventionLogger, computeInterventionMetrics } from '../src/inbox/interventions.js';
import { InMemoryInboxStore } from '../src/inbox/stores.js';

const human = (id: string, roles = ['approver']): Principal => ({ id, kind: 'human', roles });
function world() {
  const clock = new ManualClock();
  const store = new InMemoryInboxStore();
  const events = new CollectingEventSink();
  const interventions = new InterventionLogger(store, events, clock);
  const inbox = new InboxService(store, { clock, events, interventions });
  return { clock, store, events, interventions, inbox };
}
const pkg = (se: 'SE2' | 'SE3' | 'SE4', extra: Record<string, unknown> = {}) => ({ action: 'deploy:prod', sideEffectClass: se, impact: { summary: 'deploy v2', affectedComponents: ['api', 'api'] }, evidenceIds: ['ev_b', 'ev_a'], ...extra });

describe('INVARIANT: SE4 requires two distinct human approvers', () => {
  it('one approval is not enough; the same approver cannot approve twice; a second distinct approver finalises', async () => {
    const w = world();
    const { approval } = await w.inbox.requestApproval('t1', { requestedBy: 'agent:dev', taskId: 'task1', package: pkg('SE4') });
    const first = await w.inbox.decideApproval('t1', approval.approvalId, { approver: human('ann'), decision: 'approved', rationale: 'looks right', packageHash: approval.packageHash });
    expect(first.final).toBe(false);
    expect((await w.inbox.getApproval('t1', approval.approvalId))!.decision).toBeUndefined();
    await expect(w.inbox.decideApproval('t1', approval.approvalId, { approver: human('ann'), decision: 'approved', rationale: 'again', packageHash: approval.packageHash })).rejects.toMatchObject({ reason: 'DUPLICATE_APPROVER' });
    const second = await w.inbox.decideApproval('t1', approval.approvalId, { approver: human('bob'), decision: 'approved', rationale: 'agree', packageHash: approval.packageHash });
    expect(second).toMatchObject({ final: true, approval: { decision: 'approved', approver: 'user:ann', secondApprover: 'user:bob' } });
    expect(second.record!.decisions).toHaveLength(2);
    expect((await w.inbox.getApprovalRecord('t1', approval.approvalId)).recordHash).toBe(second.record!.recordHash);
    expect(w.events.ofType('approval.decided')).toHaveLength(1);
    expect(w.events.ofType('approval.partially_approved')).toHaveLength(1);
  });
  it('SE3 needs one approver; the package `two_person_rule` forces two', async () => {
    const w = world();
    const a = await w.inbox.requestApproval('t1', { requestedBy: 'agent:dev', taskId: 't', package: pkg('SE3') });
    expect((await w.inbox.decideApproval('t1', a.approval.approvalId, { approver: human('ann'), decision: 'approved', rationale: 'ok', packageHash: a.approval.packageHash })).final).toBe(true);
    const b = await w.inbox.requestApproval('t1', { requestedBy: 'agent:dev', taskId: 't', package: pkg('SE3', { twoPersonRule: true }) });
    expect((await w.inbox.decideApproval('t1', b.approval.approvalId, { approver: human('ann'), decision: 'approved', rationale: 'ok', packageHash: b.approval.packageHash })).final).toBe(false);
  });
  it('a rejection is final immediately', async () => {
    const w = world();
    const { approval } = await w.inbox.requestApproval('t1', { requestedBy: 'agent:dev', taskId: 't', package: pkg('SE4') });
    const r = await w.inbox.decideApproval('t1', approval.approvalId, { approver: human('ann'), decision: 'rejected', rationale: 'no', packageHash: approval.packageHash });
    expect(r).toMatchObject({ final: true, approval: { decision: 'rejected' } });
  });
});

describe('approval rules', () => {
  it('requester, agents, unauthorised principals, missing rationale and package mismatch are refused', async () => {
    const w = world();
    const { approval } = await w.inbox.requestApproval('t1', { requestedBy: 'user:ann', taskId: 't', package: pkg('SE3') });
    const d = (approver: Principal, extra: Partial<{ rationale: string; packageHash: string }> = {}) => w.inbox.decideApproval('t1', approval.approvalId, { approver, decision: 'approved', rationale: 'ok', packageHash: approval.packageHash, ...extra });
    await expect(d(human('ann'))).rejects.toMatchObject({ reason: 'SELF_APPROVAL' });
    await expect(d({ id: 'llm', kind: 'agent', roles: ['approver'] })).rejects.toMatchObject({ code: 'PERMISSION_DENIED', reason: 'NOT_HUMAN' });
    await expect(d(human('eve', ['viewer']))).rejects.toMatchObject({ reason: 'NOT_AUTHORIZED' });
    await expect(d(human('bob'), { rationale: ' ' })).rejects.toMatchObject({ reason: 'RATIONALE_REQUIRED' });
    await expect(d(human('bob'), { packageHash: 'other' })).rejects.toMatchObject({ reason: 'PACKAGE_MISMATCH' });
  });
  it('package hash is canonical (order of evidence / components does not matter)', () => {
    expect(packageHash(pkg('SE2') as never)).toBe(packageHash({ ...pkg('SE2'), evidenceIds: ['ev_a', 'ev_b'], impact: { summary: 'deploy v2', affectedComponents: ['api'] } } as never));
  });
});

describe('AI-drafted specs / plans: the submitter reviews the AI draft', () => {
  const specPkg = (tier: string) => ({ action: 'spec:wi_1', sideEffectClass: 'SE0', impact: { summary: 'spec:wi_1', affectedComponents: [] }, evidenceIds: [], risk: { tier }, details: { goal: 'g', acceptance: ['a'] } });
  it('the submitter (ann) approves a T2 spec and the approval is final', async () => {
    const w = world();
    const { approval } = await w.inbox.requestApproval('t1', { requestedBy: 'user:ann', workItemId: 'wi_1', package: specPkg('T2') });
    const r = await w.inbox.decideApproval('t1', approval.approvalId, { approver: human('ann'), decision: 'approved', rationale: 'spec matches my answers', packageHash: approval.packageHash });
    expect(r).toMatchObject({ final: true, approval: { decision: 'approved', approver: 'user:ann' } });
  });
  it('a T3 spec still needs someone other than the submitter (segregation of duties)', async () => {
    const w = world();
    const { approval } = await w.inbox.requestApproval('t1', { requestedBy: 'user:ann', workItemId: 'wi_1', package: specPkg('T3') });
    await expect(w.inbox.decideApproval('t1', approval.approvalId, { approver: human('ann'), decision: 'approved', rationale: 'ok', packageHash: approval.packageHash }))
      .rejects.toMatchObject({ reason: 'SELF_APPROVAL' });
    const r = await w.inbox.decideApproval('t1', approval.approvalId, { approver: human('bob'), decision: 'approved', rationale: 'ok', packageHash: approval.packageHash });
    expect(r.final).toBe(true);
  });
});

describe('questions, escalations, SLA', () => {
  it('questions need a recommended option among the options; answers record an intervention', async () => {
    const w = world();
    await expect(w.inbox.askQuestion('t1', { requestedBy: 'o', workItemId: 'wi1', question: { question: 'Which?', options: [{ id: 'a', label: 'A' }], recommendedOptionId: 'z' } })).rejects.toMatchObject({ code: 'BAD_INPUT' });
    const q = await w.inbox.askQuestion('t1', { requestedBy: 'o', workItemId: 'wi1', question: { question: 'Which?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], recommendedOptionId: 'a' } });
    await expect(w.inbox.answerQuestion('t1', q.itemId, { by: human('ann'), text: 'free' })).rejects.toMatchObject({ code: 'BAD_INPUT' });
    const ans = await w.inbox.answerQuestion('t1', q.itemId, { by: human('ann'), optionId: 'b' });
    expect(ans.status).toBe('answered');
    expect(await w.interventions.list('t1', { workItemId: 'wi1' })).toMatchObject([{ type: 'clarification', reasonCode: 'SPEC_GAP' }]);
  });
  it('sweep escalates past SLA and expires past expiry (approvals → expired, late decisions refused)', async () => {
    const w = world();
    const { approval, item } = await w.inbox.requestApproval('t1', { requestedBy: 'agent', taskId: 't', package: pkg('SE4'), slaMinutes: 10, expiresInMinutes: 60 });
    w.clock.advance(11 * 60_000);
    expect((await w.inbox.sweep('t1')).escalated.map((i) => i.itemId)).toEqual([item.itemId]);
    expect((await w.inbox.sweep('t1')).escalated).toHaveLength(0);
    w.clock.advance(60 * 60_000);
    await expect(w.inbox.decideApproval('t1', approval.approvalId, { approver: human('bob'), decision: 'approved', rationale: 'late', packageHash: approval.packageHash })).rejects.toMatchObject({ reason: 'EXPIRED' });
    expect((await w.inbox.sweep('t1')).expired).toHaveLength(1);
    expect((await w.inbox.getApproval('t1', approval.approvalId))!.decision).toBe('expired');
  });
  it('intervention metrics: rate per task and by reason', () => {
    const m = computeInterventionMetrics([
      { interventionId: 'a', tenantId: 't', taskId: 't1', type: 'steering', actor: 'u', reasonCode: 'AGENT_WRONG_APPROACH', createdAt: '' },
      { interventionId: 'b', tenantId: 't', taskId: 't1', type: 'approval', actor: 'u', reasonCode: 'POLICY_REQUIRED', createdAt: '' },
      { interventionId: 'c', tenantId: 't', workItemId: 'w', type: 'clarification', actor: 'u', reasonCode: 'SPEC_GAP', createdAt: '' },
    ], { taskIds: ['t1', 't2'] });
    expect(m).toMatchObject({ totalInterventions: 3, interventionsPerTask: 1, taskInterventionRate: 0.5, withoutTask: 1 });
    expect(m.byReason.SPEC_GAP).toBe(1);
  });
});
