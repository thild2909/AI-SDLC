import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/common/util.js';
import { CollectingEventSink } from '../src/events/sink.js';
import { InMemoryWorkStore } from '../src/work/memory-store.js';
import { WorkItemService } from '../src/work/work-items.service.js';
import { uniqueTenant } from './helpers.js';

describe('orchestrator risk re-assessment is reflected on the work item (raise only)', () => {
  it('raises the intake tier, never lowers it, never overrides a human decision', async () => {
    const events = new CollectingEventSink();
    const svc = new WorkItemService(new InMemoryWorkStore(), events, new ManualClock());
    const t = uniqueTenant();
    const wi = await svc.create(t, { projectId: 'p1', kind: 'feature', title: 'Personal finance app', createdBy: 'user:ann' }, { kind: 'human', id: 'ann' });
    expect(wi.riskTier).toBe('T1');
    expect(await svc.raiseRiskTier(t, wi.workItemId, 'T2', 'rule')).toBe(true);
    expect((await svc.get(t, wi.workItemId)).riskTier).toBe('T2');
    expect(events.ofType('work_item.risk_raised')[0]!.payload).toMatchObject({ from: 'T1', to: 'T2' });
    expect(await svc.raiseRiskTier(t, wi.workItemId, 'T1', 'rule')).toBe(false); // never lowered
    expect((await svc.get(t, wi.workItemId)).riskTier).toBe('T2');
    const human = await svc.create(t, { projectId: 'p1', kind: 'feature', title: 'x', createdBy: 'user:lead', riskTier: 'T1', riskOverrideBy: 'user:lead' }, { kind: 'human', id: 'lead' });
    expect(await svc.raiseRiskTier(t, human.workItemId, 'T3', 'rule')).toBe(false); // a human override stands
  });
});
