/** Autopilot (console Autonomous mode) end to end against the real Postgres: API fields, setAutopilot, decider → orchestrator signals. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import superjson from 'superjson';
import { Db } from '../src/db/db.js';
import { PgEventStore } from '../src/events/event-store.js';
import { PgEventSink } from '../src/events/sink.js';
import { AutopilotDecider } from '../src/inbox/autopilot.js';
import { InboxService } from '../src/inbox/inbox.service.js';
import { LifecycleService } from '../src/lifecycle/lifecycle.service.js';
import { WorkItemService } from '../src/work/work-items.service.js';
import { AUTOPILOT_TENANTS_SQL } from '../src/workers.js';
import { dbAvailable, startHarness, type Harness } from './app-harness.js';

const up = await dbAvailable();

describe.skipIf(!up)('autopilot e2e', () => {
  let h: Harness;
  let prj = '';
  let wiId = '';
  beforeAll(async () => {
    h = await startHarness();
    prj = `ap-${h.tenantA.slice(-8)}`;
    expect((await h.inject('POST', '/v1/projects', { token: 'tokA', body: { name: 'Autopilot', projectId: prj, defaultRiskFloor: 'T2' } })).status).toBe(201);
  });
  afterAll(async () => { await h?.close(); });

  it('create with autopilot, view fields (REST + tRPC), REST :autopilot and tRPC setAutopilot', async () => {
    const r = await h.inject('POST', '/v1/work-items', { token: 'tokA', body: { projectId: prj, kind: 'feature', title: 'Autonomous change', autopilot: true } });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ autopilot: true, autopilotBy: 'user:ann' });
    expect(r.json.autopilotSince).toEqual(expect.any(String));
    wiId = r.json.workItemId;
    const plain = await h.inject('POST', '/v1/work-items', { token: 'tokA', body: { projectId: prj, kind: 'feature', title: 'Manual change' } });
    expect(plain.json).toMatchObject({ autopilot: false, autopilotBy: null, autopilotSince: null });
    const list = await h.inject('GET', `/v1/work-items?projectId=${prj}`, { token: 'tokA' });
    expect(list.json.items.map((w: { autopilot: boolean }) => w.autopilot).sort()).toEqual([false, true]);

    const off = await h.inject('POST', `/v1/work-items/${wiId}:autopilot`, { token: 'tokC', body: { enabled: false } });
    expect(off.status).toBe(201); // Nest default for POST custom methods (same as :cancel / :start)
    expect(off.json).toMatchObject({ autopilot: false, autopilotBy: 'user:carl', autopilotSince: null });
    expect((await h.inject('POST', `/v1/work-items/${wiId}:autopilot`, { token: 'tokA', body: {} })).status).toBe(400);
    expect((await h.inject('POST', `/v1/work-items/${wiId}:autopilot`, { token: 'tokV', body: { enabled: true } })).status).toBe(403);
    expect((await h.inject('POST', `/v1/work-items/${wiId}:autopilot`, { token: 'tokB', body: { enabled: true } })).status).toBe(404);

    const m = await h.inject('POST', '/trpc/workItems.setAutopilot', { token: 'tokA', body: superjson.serialize({ id: wiId, enabled: true }) });
    expect(m.status).toBe(200);
    expect(superjson.deserialize(m.json.result.data)).toMatchObject({ workItemId: wiId, autopilot: true, autopilotBy: 'user:ann' });
    const q = encodeURIComponent(JSON.stringify(superjson.serialize({ id: wiId })));
    expect(superjson.deserialize((await h.inject('GET', `/trpc/workItems.get?input=${q}`, { token: 'tokA' })).json.result.data)).toMatchObject({ autopilot: true });
    const evs = (await h.app.get(PgEventStore).query(h.tenantA, { workItemId: wiId })).filter((e) => e.eventType === 'work_item.autopilot_changed');
    expect(evs.map((e) => (e.payload as { enabled: boolean }).enabled)).toEqual([true, false, true]);
  });

  it('the decider answers / approves through the human path (orchestrator signals); SE4 stays open', async () => {
    const inbox = h.app.get(InboxService);
    const A = h.tenantA;
    const common = { requestedBy: 'user:ann', workItemId: wiId, projectId: prj };
    const q = await inbox.askQuestion(A, { ...common, question: { question: 'Which?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], recommendedOptionId: 'b' } });
    const spec = await inbox.requestApproval(A, { ...common, package: { action: `spec:${wiId}`, sideEffectClass: 'SE0', impact: { summary: 'spec' }, risk: { tier: 'T1' } } });
    const se4 = await inbox.requestApproval(A, { ...common, requestedBy: 'system:orchestrator', package: { action: `deploy:${wiId}`, sideEffectClass: 'SE4', impact: { summary: 'prod' } } });
    const esc = await inbox.escalate(A, { ...common, requestedBy: 'system:orchestrator', escalation: { reason: 'G2 failing', source: 'repair_limit', options: [{ id: 'retry', label: 'Retry' }, { id: 'cancel', label: 'Cancel' }], recommendedOptionId: 'retry' } });

    const tenants = await h.app.get(Db).system(async (tx) => (await tx.query<{ tenant_id: string }>(AUTOPILOT_TENANTS_SQL)).rows.map((r) => r.tenant_id));
    expect(tenants).toContain(A);
    expect(tenants).not.toContain(h.tenantB);

    const decider = new AutopilotDecider({
      inbox, workItems: h.app.get(WorkItemService), lifecycle: h.app.get(LifecycleService), events: h.app.get(PgEventSink), graceSec: 0, maxRetries: 3,
    });
    const before = h.orchestrator.signals.length;
    const r = await decider.sweep(A);
    expect(Object.fromEntries(r.map((x) => [x.itemId, x.outcome]))).toEqual({ [q.itemId]: 'decided', [spec.item.itemId]: 'decided', [se4.item.itemId]: 'skipped', [esc.itemId]: 'decided' });
    const sig = h.orchestrator.signals.slice(before);
    expect(sig.map((s) => s.name).sort()).toEqual(['answer', 'approval_decided', 'spec_approved']);
    expect(sig.every((s) => s.actor === 'autopilot:user:ann')).toBe(true);
    expect(sig.find((s) => s.name === 'approval_decided')!.payload).toMatchObject({ decision: 'retry', inbox_item_id: esc.itemId });

    const a = (await inbox.getApproval(A, spec.approval.approvalId))!;
    expect(a).toMatchObject({ decision: 'approved', approver: 'autopilot:user:ann' });
    expect((await inbox.getItem(A, se4.item.itemId)).status).toBe('open');
    expect((await inbox.getItem(A, q.itemId)).response).toMatchObject({ by: 'autopilot:user:ann', optionId: 'b' });

    const evs = await h.app.get(PgEventStore).query(A, { workItemId: wiId });
    expect(evs.filter((e) => e.eventType === 'autopilot.decided')).toHaveLength(3);
    expect(evs.filter((e) => e.eventType === 'autopilot.skipped')).toHaveLength(1);
    await decider.sweep(A); // skipped is recorded once
    expect((await h.app.get(PgEventStore).query(A, { workItemId: wiId })).filter((e) => e.eventType === 'autopilot.skipped')).toHaveLength(1);
  });
});
