/** WorkService.AddDelegatedTask (orchestrator wil-delegation): ready child task, parent link, sealed plan untouched, idempotent. */
import { describe, expect, it } from 'vitest';
import { delegatedTaskId, delegationOf, pathWithin } from '../src/work/workflows.service.js';
import { workWorld } from './helpers.js';

const orch = { kind: 'orchestrator' as const, id: 'temporal' };

describe('addDelegatedTask', () => {
  const input = (w: Awaited<ReturnType<typeof workWorld>>, over: Record<string, unknown> = {}) => ({
    workItemId: w.wi.workItemId, parentTaskId: w.impl.taskId, delegationId: 'dlg-1', idempotencyKey: 'wf:dlg-1', role: 'qa', title: 'delegated: write tests',
    ownershipPaths: ['src/auth/**'], sideEffectClass: 'SE1' as const, depth: 1, budget: { tokens: 300, usd: 0.2, wallClockSec: 120, toolCalls: 10 }, requestedBy: 'agent:dev', ...over,
  });

  it('creates a ready, claimable child linked to its parent without changing the sealed plan; replays are idempotent', async () => {
    const w = await workWorld();
    await w.workflows.claimTask(w.tenantId, w.impl.taskId, 'wf-A');
    const before = await w.workflows.getWorkflow(w.tenantId, w.plan.workflow.workflowId);
    const a = await w.workflows.addDelegatedTask(w.tenantId, input(w), orch);
    expect(a.created).toBe(true);
    expect(a.task).toMatchObject({ taskId: delegatedTaskId(w.wi.workItemId, 'wf:dlg-1'), status: 'ready', role: 'qa', sideEffectClass: 'SE1', workflowId: before!.workflowId, dependsOn: [] });
    expect(delegationOf(a.task)).toMatchObject({ parentTaskId: w.impl.taskId, delegationId: 'dlg-1', depth: 1 });
    const after = await w.workflows.getWorkflow(w.tenantId, before!.workflowId);
    expect(after!.profileHash).toBe(before!.profileHash);
    expect(after!.descriptor.nodes).toHaveLength(2);
    const b = await w.workflows.addDelegatedTask(w.tenantId, input(w), orch);
    expect(b).toMatchObject({ created: false, task: { taskId: a.task.taskId } });
    expect(w.events.events.filter((e) => e.eventType === 'task.delegated_registered')).toHaveLength(1);
    const claim = await w.workflows.claimTask(w.tenantId, a.task.taskId, 'wf-A');
    expect(claim.task.status).toBe('leased');
  });

  it('refuses unknown / foreign / finished parents, wider side effects or paths, and key conflicts', async () => {
    const w = await workWorld();
    await expect(w.workflows.addDelegatedTask(w.tenantId, input(w, { parentTaskId: 't_nope' }), orch)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(w.workflows.addDelegatedTask(w.tenantId, input(w, { sideEffectClass: 'SE3' }), orch)).rejects.toMatchObject({ reason: 'INVALID_DELEGATION' });
    await expect(w.workflows.addDelegatedTask(w.tenantId, input(w, { ownershipPaths: ['docs/**'] }), orch)).rejects.toMatchObject({ reason: 'INVALID_DELEGATION' });
    await expect(w.workflows.addDelegatedTask(w.tenantId, input(w, { idempotencyKey: '' }), orch)).rejects.toMatchObject({ code: 'BAD_INPUT' });
    await w.workflows.addDelegatedTask(w.tenantId, input(w), orch);
    await expect(w.workflows.addDelegatedTask(w.tenantId, input(w, { idempotencyKey: 'other' }), orch)).rejects.toMatchObject({ reason: 'IDEMPOTENCY_CONFLICT' });
    await expect(w.workflows.addDelegatedTask(w.tenantId, input(w, { parentTaskId: w.qa.taskId }), orch)).rejects.toMatchObject({ reason: 'IDEMPOTENCY_CONFLICT' });
    await w.workflows.transitionTask(w.tenantId, w.impl.taskId, 'cancelled', { actor: orch, reason: 'cancelled' });
    await expect(w.workflows.addDelegatedTask(w.tenantId, input(w, { delegationId: 'dlg-2', idempotencyKey: 'k2' }), orch)).rejects.toMatchObject({ reason: 'INVALID_DELEGATION' });
  });

  it('tenant scoped: another tenant cannot delegate from the parent', async () => {
    const w = await workWorld();
    const other = await workWorld();
    await expect(other.workflows.addDelegatedTask(other.tenantId, input(w), orch)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('pathWithin mirrors the orchestrator semantics', () => {
    expect(pathWithin('src/a/**', 'src/**')).toBe(true);
    expect(pathWithin('src/a.ts', 'src')).toBe(true);
    expect(pathWithin('lib/a.ts', 'src/**')).toBe(false);
    expect(pathWithin('src/a.ts', 'src/*.ts')).toBe(true);
    expect(pathWithin('src/x/a.ts', 'src/*.ts')).toBe(false);
    expect(pathWithin('anything', '**')).toBe(true);
  });
});
