import { describe, expect, it } from 'vitest';
import type { Principal } from '../src/common/tx.js';
import { ManualClock } from '../src/common/util.js';
import { CollectingEventSink } from '../src/events/sink.js';
import { InboxService } from '../src/inbox/inbox.service.js';
import { slaTaskEscalator } from '../src/inbox/sla-escalation.js';
import { InMemoryInboxStore } from '../src/inbox/stores.js';
import { LifecycleService } from '../src/lifecycle/lifecycle.service.js';
import { FakeOrchestratorClient } from '../src/clients/orchestrator.client.js';
import { forEachTenant } from '../src/workers.js';
import { workWorld } from './helpers.js';

const ann: Principal = { id: 'ann', kind: 'human', roles: ['lead'] };
const question = { question: 'Which?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], recommendedOptionId: 'a' };

function lifecycle(over: Record<string, unknown>) {
  return new LifecycleService({ orchestrations: { get: async () => null }, ...over } as never);
}

describe('cancelWorkItem cancels the work item’s open inbox items', () => {
  it('open questions/approvals of the work item become cancelled; other work items and closed items are untouched', async () => {
    const inbox = new InboxService(new InMemoryInboxStore(), { clock: new ManualClock(), events: new CollectingEventSink() });
    const q = await inbox.askQuestion('t1', { requestedBy: 'o', workItemId: 'wi1', question });
    const { item: ap } = await inbox.requestApproval('t1', { requestedBy: 'agent:dev', workItemId: 'wi1', package: { action: 'deploy:prod', sideEffectClass: 'SE3', impact: { summary: 's', affectedComponents: [] }, evidenceIds: [] } });
    const answered = await inbox.askQuestion('t1', { requestedBy: 'o', workItemId: 'wi1', question });
    await inbox.answerQuestion('t1', answered.itemId, { by: ann, optionId: 'a' });
    const other = await inbox.askQuestion('t1', { requestedBy: 'o', workItemId: 'wi2', question });
    const transitions: unknown[] = [];
    const lc = lifecycle({ inbox, workItems: { transition: async (...a: unknown[]) => { transitions.push(a); return { workItemId: 'wi1', status: 'cancelled' }; } } });
    await lc.cancelWorkItem('t1', 'wi1', ann, 'no longer needed');
    expect(transitions).toHaveLength(1);
    expect((await inbox.getItem('t1', q.itemId)).status).toBe('cancelled');
    expect((await inbox.getItem('t1', ap.itemId)).status).toBe('cancelled');
    expect((await inbox.getApproval('t1', ap.approvalId!))!.decision).toBe('expired');
    expect((await inbox.getItem('t1', answered.itemId)).status).toBe('answered');
    expect((await inbox.getItem('t1', other.itemId)).status).toBe('open');
  });
});

describe('completion guard signal from platform data (harness_completion evidence)', () => {
  const ev = (id: string, over: Record<string, unknown> = {}) => ({ evidenceId: id, method: 'harness_completion', result: 'passed', producer: { principal: 'system:harness' }, params: { kind: 'harness_completion', contract_hash: 'c1' }, ...over });
  const mk = (evidence: Record<string, ReturnType<typeof ev>>, contractHash?: string) => lifecycle({
    workflows: { getTask: async () => ({ taskId: 'task1', ...(contractHash ? { contractHash } : {}) }) },
    evidence: { bindings: async () => Object.keys(evidence).map((evidenceId) => ({ evidenceId })), get: async (_t: string, id: string) => evidence[id] },
  });
  it('true only for passed harness_completion evidence by the harness for the task’s current contract', async () => {
    expect(await mk({}).harnessCompletionRecorded('t1', 'task1')).toBe(false);
    expect(await mk({ e1: ev('e1', { method: 'workspace_diff' }) }).harnessCompletionRecorded('t1', 'task1')).toBe(false);
    expect(await mk({ e1: ev('e1', { producer: { principal: 'agent:dev' } }) }).harnessCompletionRecorded('t1', 'task1')).toBe(false);
    expect(await mk({ e1: ev('e1', { result: 'failed' }) }).harnessCompletionRecorded('t1', 'task1')).toBe(false);
    expect(await mk({ e1: ev('e1') }, 'c2').harnessCompletionRecorded('t1', 'task1')).toBe(false);
    expect(await mk({ e1: ev('e1') }, 'c1').harnessCompletionRecorded('t1', 'task1')).toBe(true);
    expect(await mk({ e1: ev('e1') }).harnessCompletionRecorded('t1', 'task1')).toBe(true);
  });
});

describe('inbox SLA breach escalates the paused task (sla_timeout)', () => {
  it('paused task → escalated with a task.state_changed event; non-paused tasks are left alone', async () => {
    const w = await workWorld();
    const { task, lease } = await w.workflows.claimTask(w.tenantId, w.impl.taskId, 'worker-1');
    const harness = { kind: 'harness' as const, id: 'h' };
    await w.workflows.transitionTask(w.tenantId, task.taskId, 'running', { actor: harness, fencingToken: lease.fencingToken });
    await w.workflows.transitionTask(w.tenantId, task.taskId, 'paused', { actor: harness, fencingToken: lease.fencingToken, reason: 'needs_input' });
    const inbox = new InboxService(new InMemoryInboxStore(), { clock: w.clock, events: w.events, onEscalate: slaTaskEscalator(w.workflows) });
    await inbox.askQuestion(w.tenantId, { requestedBy: 'harness', taskId: task.taskId, workItemId: w.wi.workItemId, question, slaMinutes: 10, expiresInMinutes: 120 });
    await inbox.askQuestion(w.tenantId, { requestedBy: 'harness', taskId: w.qa.taskId, question, slaMinutes: 10, expiresInMinutes: 120 });
    w.clock.advance(11 * 60_000);
    expect((await inbox.sweep(w.tenantId)).escalated).toHaveLength(2);
    expect((await w.workflows.getTask(w.tenantId, task.taskId)).status).toBe('escalated');
    expect(w.events.ofType('task.state_changed').some((e) => (e.payload as { to?: string; reason?: string }).to === 'escalated' && (e.payload as { reason?: string }).reason === 'sla_timeout')).toBe(true);
    expect((await w.workflows.getTask(w.tenantId, w.qa.taskId)).status).toBe('pending');
  });
});

describe('background sweeps: one failing tenant never aborts the others', () => {
  it('runs every tenant, logs and reports failures', async () => {
    const seen: string[] = []; const warned: unknown[] = [];
    const log = { warn: (o: unknown) => { warned.push(o); } } as never;
    const r = await forEachTenant(['a', 'b', 'c'], async (t) => { seen.push(t); if (t === 'a') throw new Error('boom'); }, log, 'inbox SLA sweep');
    expect(seen).toEqual(['a', 'b', 'c']);
    expect(r.failed).toEqual(['a']);
    expect(warned).toEqual([{ tenantId: 'a', err: 'boom' }]);
  });
});

describe('rework: in_progress (changes requested) / rolled_back items get a new lifecycle run', () => {
  function setup(status: string, orchestration: Record<string, unknown> | null = { workItemId: 'wi1', workflowId: 'wi-t1-wi1', runId: 'run-1', status: 'submitted' }) {
    const orchestrator = new FakeOrchestratorClient();
    const events = new CollectingEventSink();
    const stored: Record<string, unknown>[] = [];
    const lc = lifecycle({
      orchestrator, events,
      workItems: { get: async () => ({ workItemId: 'wi1', projectId: 'p1', title: 'Reset', description: 'by email', status }) },
      orchestrations: { get: async () => orchestration, put: async (_t: string, o: Record<string, unknown>) => { stored.push(o); } },
    });
    return { lc, orchestrator, events, stored };
  }
  it('submits a rework run with the next round, the item status and the feedback', async () => {
    const { lc, orchestrator, events, stored } = setup('in_progress');
    const o = await lc.rework('t1', 'wi1', ann, '  add rate limiting  ');
    expect(orchestrator.submitted[0]!.rework).toEqual({ round: 1, fromStatus: 'in_progress', feedback: 'add rate limiting', requestedBy: 'user:ann' });
    expect(o).toMatchObject({ status: 'submitted', reworkRound: 1, runId: 'run-1' });
    expect(stored[0]).toMatchObject({ reworkRound: 1 });
    expect(events.events.map((e) => e.eventType)).toContain('work_item.rework_requested');
  });
  it('the round increases; rolled_back items are accepted', async () => {
    const { lc, orchestrator } = setup('rolled_back', { workItemId: 'wi1', workflowId: 'wi-t1-wi1', runId: 'run-2', status: 'submitted', reworkRound: 2 });
    await lc.rework('t1', 'wi1', ann, 'smoke failed');
    expect(orchestrator.submitted[0]!.rework).toMatchObject({ round: 3, fromStatus: 'rolled_back' });
  });
  it('refuses other statuses, missing feedback, never-submitted items and a still-running lifecycle', async () => {
    await expect(setup('done').lc.rework('t1', 'wi1', ann, 'x')).rejects.toMatchObject({ code: 'BAD_INPUT' });
    await expect(setup('in_progress').lc.rework('t1', 'wi1', ann, '   ')).rejects.toMatchObject({ code: 'BAD_INPUT' });
    await expect(setup('in_progress', null).lc.rework('t1', 'wi1', ann, 'x')).rejects.toMatchObject({ code: 'BAD_INPUT' });
    const s = setup('in_progress');
    s.orchestrator.running = true;
    await expect(s.lc.rework('t1', 'wi1', ann, 'x')).rejects.toMatchObject({ code: 'BUSY' });
    expect(s.stored).toHaveLength(0);
  });
});
