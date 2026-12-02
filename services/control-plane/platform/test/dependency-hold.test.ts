/** Requirement dependencies (0038): a story is held until the stories it depends on are done, then started. */
import { describe, expect, it } from 'vitest';
import { LifecycleService, type Orchestration } from '../src/lifecycle/lifecycle.service.js';

function setup() {
  const status: Record<string, string> = { a: 'in_progress', b: 'intake', c: 'intake' };
  const deps: Record<string, string[]> = { b: ['a'], c: ['a'] };
  const orch = new Map<string, Orchestration>();
  const submitted: string[] = [];
  const events: string[] = [];
  const svc = new LifecycleService({
    workItems: {
      get: async (_t: string, id: string) => ({ workItemId: id, projectId: 'p', status: status[id], level: 'story', title: id, description: '' }),
      transition: async (_t: string, id: string, to: string) => { status[id] = to; return { workItemId: id, status: to }; },
    },
    evidence: { workItemGateSummary: async () => ({ summary: {}, evidenceIds: [] }) },
    orchestrations: { get: async (_t: string, id: string) => orch.get(id) ?? null, put: async (_t: string, o: Orchestration) => { orch.set(o.workItemId, o); } },
    orchestrator: { submitWorkItem: async (r: { workItemId: string }) => { submitted.push(r.workItemId); return { workflowId: `wf-${r.workItemId}`, runId: 'r' }; } },
    events: { emit: async (e: { eventType: string }) => { events.push(e.eventType); } },
    dependencies: async (_t: string, id: string) => ({ dependsOn: deps[id] ?? [], dependents: Object.keys(deps).filter((k) => deps[k]!.includes(id)) }),
  } as never);
  return { svc, status, orch, submitted, events };
}

const by = { id: 'u', kind: 'human' as const, roles: ['member'] };

describe('dependency hold', () => {
  it('holds a story with open dependencies, refuses :start, and starts it when the dependency is done', async () => {
    const s = setup();
    expect(await s.svc.submitOrHold('t', 'b', by)).toMatchObject({ status: 'held_dependencies', lastError: 'waiting for: a' });
    await expect(s.svc.submit('t', 'b', by)).rejects.toMatchObject({ reason: 'DEPENDENCIES_OPEN' });
    expect(s.submitted).toEqual([]);
    await s.svc.transitionWorkItem('t', 'a', 'done', { actorKind: 'orchestrator' });
    expect(s.submitted).toEqual(['b']); // c was never held by dependencies (deliberate hold / not created through intake): left alone
    expect(s.orch.get('b')).toMatchObject({ status: 'submitted' });
    expect(s.events).toContain('work_item.dependencies_satisfied');
  });
});
