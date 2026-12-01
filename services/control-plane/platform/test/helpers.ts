import { ulid } from 'ulid';
import type { SpecBodyInput, WorkflowDescriptor } from '../src/common/contracts.js';
import { ManualClock } from '../src/common/util.js';
import { CollectingEventSink } from '../src/events/sink.js';
import { LeaseManager } from '../src/work/lease.js';
import { InMemoryWorkStore } from '../src/work/memory-store.js';
import { SpecService } from '../src/work/specs.service.js';
import { WorkItemService } from '../src/work/work-items.service.js';
import { WorkflowService } from '../src/work/workflows.service.js';

export const uniqueTenant = (p = 't') => `${p}-${ulid().toLowerCase()}`;

export const specBody = (acs = ['AC-1']): SpecBodyInput => ({
  goal: 'Users can reset their password',
  acceptanceCriteria: acs.map((acId) => ({ acId, statement: `${acId} holds`, verificationMethods: ['unit_test'], minProofLevel: 'P2' })),
});

export function descriptor(tenantId: string, workItemId: string, specId: string, specVersion = 1, over: Partial<WorkflowDescriptor> = {}): WorkflowDescriptor {
  return {
    workflowId: `wf_${workItemId}`, tenantId, workItemId, specId, specVersion,
    nodes: [
      { id: 'impl', kind: 'agent', role: 'developer', title: 'Implement', dependsOn: [], sideEffectClass: 'SE2', effectPolicy: { kind: 'idempotent', keyTemplate: 'impl' }, acceptanceRefs: ['AC-1'], budget: { tokens: 1000, usd: 1, wallClockSec: 600, toolCalls: 50 }, maxAttempts: 2, ownershipPaths: ['src/**'] },
      { id: 'qa', kind: 'agent', role: 'qa', title: 'Test', dependsOn: ['impl'], sideEffectClass: 'SE1', effectPolicy: { kind: 'side_effect_free' }, acceptanceRefs: ['AC-1'], budget: { tokens: 1000, usd: 1, wallClockSec: 600, toolCalls: 50 }, maxAttempts: 2, ownershipPaths: ['test/**'] },
    ],
    edges: [],
    ...over,
  };
}

/** In-memory work world: work item with an approved spec and a sealed 2-task plan. */
export async function workWorld() {
  const clock = new ManualClock();
  const store = new InMemoryWorkStore();
  const events = new CollectingEventSink();
  const leases = new LeaseManager(store, events, clock);
  const workItems = new WorkItemService(store, events, clock);
  const specs = new SpecService(store, events, clock);
  const workflows = new WorkflowService(store, leases, events, clock);
  const tenantId = uniqueTenant();
  const wi = await workItems.create(tenantId, { projectId: 'p1', kind: 'feature', title: 'Reset password', createdBy: 'user:ann' }, { kind: 'human', id: 'ann' });
  const v = await specs.createSpec(tenantId, { workItemId: wi.workItemId, lifecycleMode: 'spec_anchored', body: specBody(), createdBy: { kind: 'human', id: 'ann' } });
  await specs.submitForReview(tenantId, v.specId, 1, { kind: 'human', id: 'ann' });
  await specs.approve(tenantId, v.specId, 1, { kind: 'human', id: 'bob' });
  const plan = await workflows.upsertPlan(tenantId, descriptor(tenantId, wi.workItemId, v.specId), { kind: 'orchestrator', id: 'o' });
  const byNode = Object.fromEntries(plan.tasks.map((t) => [t.nodeId, t]));
  return { clock, store, events, leases, workItems, specs, workflows, tenantId, wi, spec: v, plan, impl: byNode.impl!, qa: byNode.qa! };
}

export const passingSummary = (gates: Array<'G1' | 'G2' | 'G3'> = ['G1', 'G2', 'G3']) => ({ requiredGates: gates, results: gates.map((g, i) => ({ gate: g, status: 'passed' as const, gateResultId: `gr_${i}` })) });
