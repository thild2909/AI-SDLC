/** Project runs ("Human as Requester") end to end against the real Postgres: REST/tRPC, ProjectLifecycle steps, decision log, epic signal routing. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import superjson from 'superjson';
import { Db } from '../src/db/db.js';
import { jsonToStruct, structToJson } from '../src/grpc/codec.js';
import { InboxService } from '../src/inbox/inbox.service.js';
import { LifecycleService } from '../src/lifecycle/lifecycle.service.js';
import { ProjectRunService } from '../src/project-runs/project-runs.service.js';
import { dbAvailable, startHarness, type Harness } from './app-harness.js';

const up = await dbAvailable();
const ann = { id: 'ann', kind: 'human' as const, roles: ['admin', 'approver'] };

describe.skipIf(!up)('project runs e2e', () => {
  let h: Harness;
  let prj = '';
  let runId = '';
  let epic = '';
  beforeAll(async () => {
    h = await startHarness();
    prj = `pr-${h.tenantA.slice(-8)}`;
    expect((await h.inject('POST', '/v1/projects', { token: 'tokA', body: { name: 'CRM', projectId: prj, defaultRiskFloor: 'T2' } })).status).toBe(201);
  });
  afterAll(async () => { await h?.close(); });

  it('autonomy mode: supervised by default, set by lead/admin only, policy table', async () => {
    expect((await h.inject('GET', `/v1/projects/${prj}/autonomy`, { token: 'tokA' })).json).toMatchObject({ projectId: prj, mode: 'supervised' });
    expect((await h.inject('PUT', `/v1/projects/${prj}/autonomy`, { token: 'tokC', body: { mode: 'requester' } })).status).toBe(403);
    const r = await h.inject('PUT', `/v1/projects/${prj}/autonomy`, { token: 'tokA', body: { mode: 'requester' } });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ mode: 'requester', by: 'user:ann' });
    expect((await h.inject('GET', `/v1/projects/${prj}/autonomy`, { token: 'tokB' })).status).toBe(404);
    const pol = await h.inject('GET', '/v1/autonomy/policy', { token: 'tokV' });
    expect(pol.json.table.length).toBeGreaterThan(5);
  });

  it('POST :run creates the epic + run and starts ProjectLifecycle; one active run per project', async () => {
    const r = await h.inject('POST', `/v1/projects/${prj}:run`, { token: 'tokA', body: { request: 'Tôi muốn xây dựng một hệ thống CRM quản lý khách hàng, nhân viên kinh doanh, cơ hội bán hàng và báo cáo doanh thu', mode: 'requester', budget: { maxUsd: 50, wipLimit: 2 } } });
    expect(r.status).toBe(201);
    expect(r.json.run).toMatchObject({ projectId: prj, mode: 'requester', status: 'running', phase: 'intake' });
    runId = r.json.run.runId;
    epic = r.json.run.epicWorkItemId;
    const started = h.orchestrator.projects.at(-1)!;
    expect(started).toMatchObject({ runId, epicWorkItemId: epic, mode: 'requester', budget: { maxUsd: 50, wipLimit: 2 } });
    expect((await h.inject('POST', `/v1/projects/${prj}:run`, { token: 'tokA', body: { request: 'another whole product please', mode: 'supervised' } })).status).toBe(409);
    expect((await h.inject('POST', `/v1/projects/${prj}:run`, { token: 'tokV', body: { request: 'viewer cannot start runs', mode: 'supervised' } })).status).toBe(403);
  });

  it('epic inbox decisions are signalled to the project workflow', async () => {
    const inbox = h.app.get(InboxService);
    const a = await inbox.requestApproval(h.tenantA, { requestedBy: 'system:orchestrator', workItemId: epic, projectId: prj,
      package: { action: `project.prd:${epic}`, sideEffectClass: 'SE2', impact: { summary: 'PRD' } } });
    await h.app.get(LifecycleService).decide(h.tenantA, a.item.itemId, ann, { decision: 'approve', rationale: 'scope ok', packageHash: a.approval.packageHash });
    const s = h.orchestrator.signals.at(-1)!;
    expect(s.ref.workflowId).toBe(`prj-${h.tenantA}-${runId}`);
    expect(s).toMatchObject({ name: 'approval_decided', payload: { inbox_item_id: a.item.itemId, approved: true } });
  });

  it('ProjectLifecycle steps: classify/log, PRD, backlog, estimate, schedule, acceptance, release, delivery', async () => {
    const svc = h.app.get(ProjectRunService);
    const A = h.tenantA;
    const item = (n: number, title: string) => ({ ref: `P-${n}`, kind: 'feature' as const, title, description: `- ${title} works`, priority: 'must' as const, valueScore: 0.8, acceptanceCriteria: [`${title} works`], dependsOn: [], rationale: 'fake' });
    h.ai.decomposition = { items: [item(1, 'Customers'), item(2, 'Opportunities')], decidedBy: 'rule', agentRunId: 'ar_fake', notes: [] };
    await svc.step(A, runId, 'phase', { phase: 'prd', status: 'running' });
    expect(await svc.step(A, runId, 'classify', { action: `project.prd` })).toMatchObject({ decisionClass: 'business_critical', subtype: 'requirements', needsHuman: true });
    expect(await svc.step(A, runId, 'classify', { action: 'project.backlog_accept' })).toMatchObject({ needsHuman: false });
    await svc.step(A, runId, 'record_prd', { spec: { spec_id: `PRD-${epic}`, goal: 'CRM', requirements: [{ id: 'FR-1', kind: 'functional', text: 'customers' }] } });
    await svc.step(A, runId, 'confirm_prd', { by: 'user:ann' });
    const f = await svc.step(A, runId, 'decompose', { workItemId: epic, childLevel: 'feature' }) as { proposalId: string; items: unknown[] };
    expect(f.items.length).toBeGreaterThan(0);
    const again = await svc.step(A, runId, 'decompose', { workItemId: epic, childLevel: 'feature' }) as { proposalId: string };
    expect(again.proposalId).toBe(f.proposalId); // idempotent on retry
    const fc = await svc.step(A, runId, 'accept', { workItemId: epic, proposalId: f.proposalId }) as { created: Array<{ workItemId: string }> };
    expect(fc.created.length).toBeGreaterThan(0);
    const feature = fc.created[0]!.workItemId;
    const s = await svc.step(A, runId, 'decompose', { workItemId: feature, childLevel: 'story' }) as { proposalId: string };
    const sc = await svc.step(A, runId, 'accept', { workItemId: feature, proposalId: s.proposalId }) as { created: Array<{ workItemId: string }> };
    expect(sc.created.length).toBeGreaterThan(0);
    const est = await svc.step(A, runId, 'estimate', {}) as { estimates: unknown[]; totalPoints: number };
    expect(est.estimates.length).toBe(sc.created.length);
    const stories = await svc.step(A, runId, 'stories', {}) as { stories: Array<{ workItemId: string; level: string; status: string }>; usage: { tokens: number } };
    expect(stories.stories.every((x) => x.level === 'story')).toBe(true);
    const first = stories.stories[0]!.workItemId;
    const before = h.orchestrator.submitted.length;
    expect(await svc.step(A, runId, 'submit', { workItemId: first })).toMatchObject({ orchestration: expect.stringMatching(/submitted|held_dependencies/) });
    expect(h.orchestrator.submitted.length).toBeGreaterThanOrEqual(before);
    await svc.step(A, runId, 'decision', { action: `story.rework:${first}`, workItemId: first, decisionClass: 'reversible_technical', rule: 'bounded_automatic_rework', outcome: 'auto_resolved', reversible: true, reason: 'r' });
    expect(await svc.step(A, runId, 'acceptance', {})).toMatchObject({ passed: false });
    expect(await svc.step(A, runId, 'release', { workItemIds: [first] })).toMatchObject({ status: 'skipped' });
    await svc.step(A, runId, 'deliver', { package: { summary: 'CRM delivered' } });
    await svc.step(A, runId, 'finish', { status: 'done' });

    const v = await h.inject('GET', `/v1/projects/${prj}/run`, { token: 'tokV' });
    expect(v.status).toBe(200);
    expect(v.json.run).toMatchObject({ runId, status: 'done', phase: 'delivered', prdConfirmedBy: 'user:ann' });
    expect(v.json.timeline.map((p: { phase: string }) => p.phase)).toEqual(expect.arrayContaining(['intake', 'prd', 'delivered']));
    expect(v.json.stories.length).toBeGreaterThan(0);
    expect(Object.keys(v.json.board).length).toBeGreaterThan(0);
    expect(v.json.delivery).toMatchObject({ summary: 'CRM delivered', runId, prd: { goal: 'CRM' }, decisions: { total: expect.any(Number) } });
    const rules = v.json.decisions.map((d: { rule: string }) => d.rule);
    expect(rules).toEqual(expect.arrayContaining(['bounded_automatic_rework']));
    const d = await h.inject('GET', `/v1/projects/${prj}/autonomy/decisions?runId=${runId}`, { token: 'tokA' });
    expect(d.json.items.length).toBe(v.json.decisions.length);
    // the decision log is append-only for the application role
    await expect(h.app.get(Db).withTenant(A, (tx) => tx.query('UPDATE work.autonomy_decisions SET reason = $1', ['x']))).rejects.toThrow();
  });

  it('gRPC ProjectRunService.Step (what the orchestrator calls)', async () => {
    const c = h.grpcClient('ProjectRunService' as never);
    const r = await h.call(c, 'Step', { scope: { tenantId: h.tenantA, projectId: prj, principal: 'system:orchestrator' }, runId, step: 'state', input: jsonToStruct({}) });
    expect(structToJson(r.output)).toMatchObject({ runId, epicWorkItemId: epic, mode: 'requester', prdConfirmed: true });
    await expect(h.call(c, 'Step', { scope: { tenantId: h.tenantB }, runId, step: 'state', input: jsonToStruct({}) })).rejects.toBeDefined(); // RLS: other tenant
    await expect(h.call(c, 'Step', { scope: { tenantId: h.tenantA }, runId, step: 'nope', input: jsonToStruct({}) })).rejects.toBeDefined();
  });

  it('tRPC get / list; a finished run frees the project; cancel', async () => {
    const q = encodeURIComponent(JSON.stringify(superjson.serialize({ projectId: prj })));
    const list = superjson.deserialize((await h.inject('GET', `/trpc/projectRuns.list?input=${q}`, { token: 'tokA' })).json.result.data) as { items: Array<{ runId: string }> };
    expect(list.items.map((x) => x.runId)).toContain(runId);
    const r = await h.inject('POST', `/v1/projects/${prj}:run`, { token: 'tokA', body: { request: 'second iteration of the CRM with reports', mode: 'supervised' } });
    expect(r.status).toBe(201);
    const c = await h.inject('POST', `/v1/projects/${prj}/run:cancel`, { token: 'tokA', body: { reason: 'not now' } });
    expect(c.status).toBe(200);
    expect(c.json.run).toMatchObject({ status: 'cancelled' });
    expect(h.orchestrator.signals.at(-1)).toMatchObject({ name: 'cancel' });
    expect((await h.inject('POST', `/v1/projects/${prj}/run:cancel`, { token: 'tokA', body: {} })).status).toBe(404);
  });
});
