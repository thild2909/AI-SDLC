import { describe, expect, it } from 'vitest';
import type { Principal } from '../src/common/tx.js';
import { ManualClock } from '../src/common/util.js';
import { CollectingEventSink } from '../src/events/sink.js';
import { AutopilotDecider } from '../src/inbox/autopilot.js';
import { isAutopilotPrincipal, mintAutopilotPrincipal } from '../src/inbox/autopilot-principal.js';
import { InboxService, principalRef } from '../src/inbox/inbox.service.js';
import { InMemoryInboxStore } from '../src/inbox/stores.js';
import { LifecycleService } from '../src/lifecycle/lifecycle.service.js';
import { InMemoryWorkStore } from '../src/work/memory-store.js';
import { WorkItemService } from '../src/work/work-items.service.js';
import { uniqueTenant } from './helpers.js';

const ann: Principal = { id: 'ann', kind: 'human', roles: ['member'] };
const bob: Principal = { id: 'bob', kind: 'human', roles: ['approver'] };
const question = { question: 'Which DB?', options: [{ id: 'pg', label: 'PostgreSQL' }, { id: 'my', label: 'MySQL' }], recommendedOptionId: 'my' };
const pkg = (action: string, sideEffectClass = 'SE2', extra: Record<string, unknown> = {}) => ({ action, sideEffectClass, impact: { summary: 'impact', affectedComponents: [] }, evidenceIds: [], ...extra });
const esc = (options: string[], recommendedOptionId?: string) => ({ reason: 'gate G2 failed 3x', source: 'repair_limit', options: options.map((id) => ({ id, label: id })), ...(recommendedOptionId ? { recommendedOptionId } : {}) });

async function world(opts: { graceSec?: number; maxRetries?: number; autopilot?: boolean } = {}) {
  const clock = new ManualClock();
  const events = new CollectingEventSink();
  const inbox = new InboxService(new InMemoryInboxStore(), { clock, events });
  const workItems = new WorkItemService(new InMemoryWorkStore(), events, clock);
  const tenantId = uniqueTenant();
  const wi = await workItems.create(tenantId, { projectId: 'p1', kind: 'feature', title: 'Autopilot me', createdBy: 'user:ann', autopilot: opts.autopilot ?? true }, { kind: 'human', id: 'ann' });
  const signals: Array<{ name: string; payload: Record<string, unknown>; actor: string }> = [];
  const lifecycle = new LifecycleService({
    inbox, workItems, events,
    orchestrations: { get: async () => ({ workItemId: wi.workItemId, workflowId: 'wf-temporal', runId: 'r1', status: 'submitted' }) },
    orchestrator: { signal: async (_ref: unknown, name: string, payload: Record<string, unknown>, actor: string) => { signals.push({ name, payload, actor }); } },
  } as never);
  const decider = new AutopilotDecider({ inbox, workItems, lifecycle, events, clock, graceSec: opts.graceSec ?? 45, maxRetries: opts.maxRetries ?? 3 });
  const common = { requestedBy: 'user:ann', workItemId: wi.workItemId, projectId: 'p1' };
  return { clock, events, inbox, workItems, tenantId, wi, signals, lifecycle, decider, common };
}

describe('autopilot principal', () => {
  it('only minted principals pass as autopilot; the ref is autopilot:<enabled-by>', () => {
    const p = mintAutopilotPrincipal('user:ann');
    expect(isAutopilotPrincipal(p)).toBe(true);
    expect(principalRef(p)).toBe('autopilot:user:ann');
    const fake: Principal = { id: 'autopilot', kind: 'service', roles: ['approver', 'member'] };
    expect(isAutopilotPrincipal(fake)).toBe(false);
    expect(isAutopilotPrincipal({ ...p })).toBe(false); // a copy (e.g. deserialised) is not one
    expect(principalRef(fake)).toBe('service:autopilot');
  });
  it('a look-alike service principal is still refused by the inbox (humans only)', async () => {
    const w = await world();
    const q = await w.inbox.askQuestion(w.tenantId, { ...w.common, question });
    await expect(w.inbox.answerQuestion(w.tenantId, q.itemId, { by: { id: 'autopilot', kind: 'service', roles: ['approver'] }, optionId: 'pg' })).rejects.toMatchObject({ reason: 'NOT_HUMAN' });
  });
});

describe('work item autopilot flag', () => {
  it('create(autopilot) records autopilot_by = creator; setAutopilot toggles with an event', async () => {
    const w = await world();
    expect(w.wi).toMatchObject({ autopilot: true, autopilotBy: 'user:ann' });
    expect(w.wi.autopilotSince).toBeDefined();
    expect(w.events.ofType('work_item.autopilot_changed')).toHaveLength(1);
    const off = await w.workItems.setAutopilot(w.tenantId, w.wi.workItemId, false, 'user:bob', { kind: 'human', id: 'bob' });
    expect(off).toMatchObject({ autopilot: false, autopilotBy: 'user:bob' });
    expect(off.autopilotSince).toBeUndefined();
    await w.workItems.setAutopilot(w.tenantId, w.wi.workItemId, false, 'user:bob', { kind: 'human', id: 'bob' }); // no-op
    expect(w.events.ofType('work_item.autopilot_changed').map((e) => e.payload)).toEqual([
      { enabled: true, previous: false, by: 'user:ann' }, { enabled: false, previous: true, by: 'user:bob', status: 'intake' },
    ]);
    expect((await w.workItems.get(w.tenantId, w.wi.workItemId)).autopilot).toBe(false);
  });
});

describe('AutopilotDecider', () => {
  it('respects the grace period, then answers a question with the recommended option (marked as assumption) and signals `answer`', async () => {
    const w = await world();
    const q = await w.inbox.askQuestion(w.tenantId, { ...w.common, question });
    w.clock.advance(44_000);
    expect(await w.decider.sweep(w.tenantId)).toEqual([]);
    expect((await w.inbox.getItem(w.tenantId, q.itemId)).status).toBe('open');
    w.clock.advance(2_000);
    const [r] = await w.decider.sweep(w.tenantId);
    expect(r).toMatchObject({ itemId: q.itemId, outcome: 'decided', decision: 'my', kind: 'question' });
    const after = await w.inbox.getItem(w.tenantId, q.itemId);
    expect(after.status).toBe('answered');
    expect(after.response).toMatchObject({ by: 'autopilot:user:ann', optionId: 'my' });
    expect(after.response!.text).toMatch(/^\[autopilot assumption\] MySQL/);
    expect(w.signals).toEqual([expect.objectContaining({ name: 'answer', actor: 'autopilot:user:ann', payload: expect.objectContaining({ inbox_item_id: q.itemId, optionId: 'my' }) })]);
    const ev = w.events.ofType('autopilot.decided');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.payload).toMatchObject({ itemId: q.itemId, kind: 'question', decision: 'my', workItemId: w.wi.workItemId });
    expect(String(ev[0]!.payload.rationale)).toMatch(/^Autopilot \(Autonomous mode, enabled by user:ann\): /);
    expect(await w.decider.sweep(w.tenantId)).toEqual([]); // nothing left open
  });

  it('a free-text placeholder option ("Answer in free text") is not an answer: the default instruction is given instead', async () => {
    const w = await world();
    const q = await w.inbox.askQuestion(w.tenantId, { ...w.common, question: { question: 'What are the acceptance criteria?', options: [{ id: 'free_text', label: 'Answer in free text' }], recommendedOptionId: 'free_text' } });
    w.clock.advance(46_000);
    const [r] = await w.decider.sweep(w.tenantId);
    expect(r).toMatchObject({ itemId: q.itemId, outcome: 'decided', decision: 'free_text' });
    const after = await w.inbox.getItem(w.tenantId, q.itemId);
    expect(after.response!.text).not.toMatch(/Answer in free text/);
    expect(after.response!.text).toMatch(/^\[autopilot assumption\] No additional input from the requester/);
  });

  it('leaves work items without autopilot and items answered by a human alone', async () => {
    const w = await world({ autopilot: false });
    await w.inbox.askQuestion(w.tenantId, { ...w.common, question });
    w.clock.advance(60_000);
    expect(await w.decider.sweep(w.tenantId)).toEqual([]);
    expect(w.signals).toEqual([]);
  });

  it('never decides SDLC stage gates (spec / plan / release …): the requester (a member, no approver role) decides them', async () => {
    const w = await world({ graceSec: 0 });
    const spec = await w.inbox.requestApproval(w.tenantId, { ...w.common, package: pkg(`spec:${w.wi.workItemId}`, 'SE0', { risk: { tier: 'T1' } }) });
    const plan = await w.inbox.requestApproval(w.tenantId, { ...w.common, package: pkg(`plan:${w.wi.workItemId}`, 'SE0', { risk: { tier: 'T1' } }) });
    const rel = await w.inbox.requestApproval(w.tenantId, { ...w.common, package: pkg(`release:${w.wi.workItemId}`, 'SE3', { risk: { tier: 'T1' } }) });
    expect((await w.decider.sweep(w.tenantId)).map((x) => x.outcome)).toEqual(['skipped', 'skipped', 'skipped']);
    expect(w.signals).toEqual([]);
    await expect(w.inbox.decideApproval(w.tenantId, spec.approval.approvalId, { approver: mintAutopilotPrincipal('user:ann'), decision: 'approved', rationale: 'x', packageHash: spec.approval.packageHash }))
      .rejects.toMatchObject({ reason: 'NOT_HUMAN' });
    for (const { approval } of [spec, plan, rel]) {
      const r = await w.inbox.decideApproval(w.tenantId, approval.approvalId, { approver: ann, decision: 'approved', rationale: 'looks right', packageHash: approval.packageHash });
      expect(r.approval.decision).toBe('approved');
      expect(r.approval.approver).toBe('user:ann');
    }
  });

  it('approves single-approver approvals that are not stage gates; approver ≠ requester', async () => {
    const w = await world({ graceSec: 0 });
    const task = await w.inbox.requestApproval(w.tenantId, { ...w.common, requestedBy: 'orchestrator', package: pkg('task:T-1', 'SE1') });
    expect((await w.decider.sweep(w.tenantId)).map((x) => x.outcome)).toEqual(['decided']);
    const a = (await w.inbox.getApproval(w.tenantId, task.approval.approvalId))!;
    expect(a.decision).toBe('approved');
    expect(a.approver).toBe('autopilot:user:ann');
    expect(a.rationale).toMatch(/^Autopilot \(Autonomous mode, enabled by user:ann\)/);
  });

  it('SE4 / two-person approvals stay human: skipped once with an event, and the inbox refuses autopilot as an approver', async () => {
    const w = await world({ graceSec: 0 });
    const se4 = await w.inbox.requestApproval(w.tenantId, { ...w.common, requestedBy: 'orchestrator', package: pkg('deploy:prod', 'SE4') });
    const two = await w.inbox.requestApproval(w.tenantId, { ...w.common, requestedBy: 'orchestrator', package: pkg('release:x', 'SE3', { twoPersonRule: true }) });
    expect((await w.decider.sweep(w.tenantId)).map((x) => x.outcome)).toEqual(['skipped', 'skipped']);
    expect((await w.decider.sweep(w.tenantId)).map((x) => x.outcome)).toEqual(['skipped', 'skipped']);
    expect(w.events.ofType('autopilot.skipped')).toHaveLength(2); // once per item
    expect(w.signals).toEqual([]);
    expect((await w.inbox.getItem(w.tenantId, se4.item.itemId)).status).toBe('open');
    await expect(w.inbox.decideApproval(w.tenantId, two.approval.approvalId, { approver: mintAutopilotPrincipal('user:ann'), decision: 'approved', rationale: 'x', packageHash: two.approval.packageHash }))
      .rejects.toMatchObject({ reason: 'NOT_HUMAN' });
    // humans still decide it
    await w.inbox.decideApproval(w.tenantId, se4.approval.approvalId, { approver: bob, decision: 'approved', rationale: 'ok', packageHash: se4.approval.packageHash });
    expect((await w.inbox.getItem(w.tenantId, se4.item.itemId)).status).toBe('open'); // still needs a second human
  });

  it('escalations: recommended option, else retry, else replan, else first option — via approval_decided', async () => {
    const w = await world({ graceSec: 0, maxRetries: 10 });
    const cases: Array<[string[], string | undefined, string]> = [[['retry', 'cancel', 'replan'], 'replan', 'replan'], [['cancel', 'replan', 'retry'], undefined, 'retry'], [['cancel', 'replan'], undefined, 'replan'], [['skip', 'cancel'], undefined, 'skip']];
    for (const [options, rec, expected] of cases) {
      const e = await w.inbox.escalate(w.tenantId, { ...w.common, requestedBy: 'orchestrator', escalation: esc(options, rec) });
      const [r] = await w.decider.sweep(w.tenantId);
      expect(r).toMatchObject({ itemId: e.itemId, outcome: 'decided', decision: expected });
      expect(w.signals.at(-1)).toMatchObject({ name: 'approval_decided', payload: { decision: expected, inbox_item_id: e.itemId } });
    }
  });

  it('caps escalation decisions per work item, then cancels (gave_up); without a cancel option it leaves the item to a human', async () => {
    const w = await world({ graceSec: 0, maxRetries: 2 });
    for (let i = 0; i < 2; i++) {
      await w.inbox.escalate(w.tenantId, { ...w.common, requestedBy: 'orchestrator', escalation: esc(['retry', 'cancel'], 'retry') });
      expect((await w.decider.sweep(w.tenantId))[0]).toMatchObject({ outcome: 'decided', decision: 'retry' });
    }
    const third = await w.inbox.escalate(w.tenantId, { ...w.common, requestedBy: 'orchestrator', escalation: esc(['retry', 'cancel'], 'retry') });
    expect((await w.decider.sweep(w.tenantId))[0]).toMatchObject({ itemId: third.itemId, outcome: 'gave_up', decision: 'cancel' });
    expect(w.signals.at(-1)).toMatchObject({ name: 'approval_decided', payload: { decision: 'cancel' } });
    expect(w.events.ofType('autopilot.gave_up')).toHaveLength(1);
    const stuck = await w.inbox.escalate(w.tenantId, { ...w.common, requestedBy: 'orchestrator', escalation: esc(['retry', 'replan'], 'retry') });
    expect((await w.decider.sweep(w.tenantId))[0]).toMatchObject({ itemId: stuck.itemId, outcome: 'gave_up' });
    await w.decider.sweep(w.tenantId);
    expect((await w.inbox.getItem(w.tenantId, stuck.itemId)).status).toBe('open');
    expect(w.events.ofType('autopilot.gave_up')).toHaveLength(2);
  });

  it('a concurrent human decision makes the autopilot attempt fail softly (logged, other items still decided)', async () => {
    const w = await world({ graceSec: 0 });
    const q1 = await w.inbox.askQuestion(w.tenantId, { ...w.common, question });
    w.clock.advance(1);
    const q2 = await w.inbox.askQuestion(w.tenantId, { ...w.common, question });
    const real = w.lifecycle.decide.bind(w.lifecycle);
    let first = true;
    const flaky = { decide: async (...a: Parameters<typeof real>) => { if (first) { first = false; await w.inbox.answerQuestion(w.tenantId, a[1], { by: ann, optionId: 'pg' }); } return real(...a); } };
    const d = new AutopilotDecider({ inbox: w.inbox, workItems: w.workItems, lifecycle: flaky, events: w.events, clock: w.clock, graceSec: 0, maxRetries: 3, logger: { warn: () => undefined } });
    const r = await d.sweep(w.tenantId);
    expect(r.map((x) => x.outcome)).toEqual(['failed', 'decided']);
    expect((await w.inbox.getItem(w.tenantId, q1.itemId)).response?.by).toBe('user:ann');
    expect((await w.inbox.getItem(w.tenantId, q2.itemId)).response?.by).toBe('autopilot:user:ann');
  });
});
