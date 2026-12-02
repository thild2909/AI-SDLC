/** Stories whose submit failed while the orchestrator / Temporal was down are re-submitted once it is back (inbox sweep). */
import { describe, expect, it } from 'vitest';
import { LifecycleService, type Orchestration } from '../src/lifecycle/lifecycle.service.js';
import { InboxSweeper } from '../src/workers.js';

function setup(initiallyDown = true) {
  const orch = new Map<string, Orchestration>();
  const calls: string[] = [];
  const state = { down: initiallyDown };
  const svc = new LifecycleService({
    workItems: { get: async (_t: string, id: string) => ({ workItemId: id, projectId: 'p', status: 'intake', level: 'story', title: id, description: '' }) },
    orchestrations: {
      get: async (_t: string, id: string) => orch.get(id) ?? null,
      put: async (_t: string, o: Orchestration) => { orch.set(o.workItemId, o); },
      pendingSubmitTenants: async () => ([...orch.values()].some((o) => o.status === 'pending_submit') ? ['t'] : []),
      listPendingSubmit: async () => [...orch.values()].filter((o) => o.status === 'pending_submit').map((o) => o.workItemId),
    },
    orchestrator: {
      submitWorkItem: async (r: { workItemId: string }) => {
        calls.push(r.workItemId);
        if (state.down) throw new Error('14 UNAVAILABLE: dial tcp 127.0.0.1:7233: connection refused');
        return { workflowId: `wf-${r.workItemId}`, runId: 'r' };
      },
    },
  } as never);
  return { svc, orch, calls, state };
}

const by = { id: 'u', kind: 'human' as const, roles: ['member'] };

describe('pending_submit re-submit', () => {
  it('keeps the story pending while the orchestrator is down, then submits it once it is back', async () => {
    const s = setup();
    expect(await s.svc.submit('t', 'a', by)).toMatchObject({ status: 'pending_submit' });
    await s.svc.submit('t', 'b', by);

    // still down: one attempt, then the tenant is skipped (no hammering the rest)
    s.calls.length = 0;
    expect(await s.svc.resubmitPending()).toEqual({ submitted: 0, failed: 1 });
    expect(s.calls).toHaveLength(1);

    s.state.down = false;
    expect(await s.svc.resubmitPending()).toEqual({ submitted: 2, failed: 0 });
    expect(s.orch.get('a')).toMatchObject({ status: 'submitted', workflowId: 'wf-a' });
    expect(s.orch.get('b')).toMatchObject({ status: 'submitted', workflowId: 'wf-b' });

    // nothing left: no calls
    s.calls.length = 0;
    expect(await s.svc.resubmitPending()).toEqual({ submitted: 0, failed: 0 });
    expect(s.calls).toEqual([]);
  });

  it('the inbox sweep runs the re-submit before its other work', async () => {
    let ran = 0;
    const sweeper = new InboxSweeper(
      { system: async () => [] } as never, { sweep: async () => undefined } as never, 1, undefined, undefined,
      { retryFailedSignals: async () => 0, resubmitPending: async () => { ran++; return { submitted: 1, failed: 0 }; } },
    );
    await (sweeper as unknown as { tick(): Promise<void> }).tick();
    expect(ran).toBe(1);
  });
});
