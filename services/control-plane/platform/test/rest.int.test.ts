/** E2E REST (/v1) + tRPC via Fastify inject against the real Postgres. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import superjson from 'superjson';
import { dbAvailable, spec, startHarness, type Harness } from './app-harness.js';

const up = await dbAvailable();

describe.skipIf(!up)('REST /v1 e2e', () => {
  let h: Harness;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(async () => { await h?.close(); });

  it('health, readiness and Prometheus metrics are public', async () => {
    expect((await h.inject('GET', '/healthz')).json).toEqual({ status: 'ok' });
    const r = await h.inject('GET', '/readyz');
    expect(r.status).toBe(200);
    expect(r.json.checks).toMatchObject({ db: 'ok', grpc: 'ok' });
    expect((await h.inject('GET', '/metrics')).body).toContain('http_server_request_duration_seconds');
  });

  it('auth: missing/invalid token → 401 problem+json; viewer cannot write (RBAC); service token needs opt-in route', async () => {
    const r = await h.inject('GET', '/v1/work-items');
    expect(r.status).toBe(401);
    expect(r.json).toMatchObject({ code: 'NEED_LOGIN', status: 401 });
    expect((await h.inject('GET', '/v1/work-items', { token: 'nope' })).status).toBe(401);
    expect((await h.inject('POST', '/v1/projects', { token: 'tokV', body: { name: 'x' } })).status).toBe(403);
    expect((await h.inject('GET', '/v1/work-items', { token: 'svc-secret', headers: { 'x-msn-tenant': h.tenantA } })).status).toBe(403);
    expect((await h.inject('GET', '/v1/metrics/kpi', { token: 'svc-secret', headers: { 'x-msn-tenant': h.tenantA } })).status).toBe(200);
  });

  let wiId = '';
  let prj = '';
  let specId = '';
  it('project → work item intake (submitted to the orchestrator) → detail with timeline', async () => {
    prj = `shop-${h.tenantA.slice(-8)}`; // project ids are globally unique (core.projects PK)
    expect((await h.inject('POST', '/v1/projects', { token: 'tokA', body: { name: 'Shop', projectId: prj, defaultRiskFloor: 'T1' } })).status).toBe(201);
    expect((await h.inject('POST', `/v1/projects/${prj}/repositories`, { token: 'tokA', body: { provider: 'github', externalRef: 'acme/shop' } })).status).toBe(201);
    // connected repositories are listable by any member of the tenant; unknown project = 404
    const repos = await h.inject('GET', `/v1/projects/${prj}/repositories`, { token: 'tokV' });
    expect(repos.status).toBe(200);
    expect(repos.json.items).toEqual([expect.objectContaining({ projectId: prj, provider: 'github', externalRef: 'acme/shop', defaultBranch: 'main' })]);
    expect((await h.inject('GET', '/v1/projects/no-such-project/repositories', { token: 'tokA' })).status).toBe(404);
    const r = await h.inject('POST', '/v1/work-items', { token: 'tokA', body: { projectId: prj, kind: 'feature', title: 'Password reset', touchedPaths: ['src/ui/form.tsx'] } });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ status: 'intake', riskTier: 'T1', autonomy: 'L1', orchestration: { status: 'submitted' } });
    wiId = r.json.workItemId;
    expect(h.orchestrator.submitted.at(-1)).toMatchObject({ workItemId: wiId, scope: { tenantId: h.tenantA } });
    const d = await h.inject('GET', `/v1/work-items/${wiId}`, { token: 'tokA' });
    expect(d.json.timeline[0]).toMatchObject({ from: null, to: 'intake' });
    const list = await h.inject('GET', `/v1/work-items?projectId=${prj}&limit=10`, { token: 'tokA' });
    expect(list.json.items.map((x: { workItemId: string }) => x.workItemId)).toContain(wiId);
    expect((await h.inject('POST', '/v1/work-items', { token: 'tokA', body: { projectId: 'nope', kind: 'feature', title: 'x' } })).status).toBe(404);
    expect((await h.inject('POST', '/v1/work-items', { token: 'tokA', body: { projectId: prj, kind: 'wat', title: 'x' } })).json).toMatchObject({ status: 400, code: 'BAD_INPUT' });
  });

  it('tenant isolation: another tenant sees 404, never the data', async () => {
    expect((await h.inject('GET', `/v1/work-items/${wiId}`, { token: 'tokB' })).status).toBe(404);
    expect((await h.inject('GET', '/v1/work-items', { token: 'tokB' })).json.items).toEqual([]);
  });

  it('spec draft → approve (signal to orchestrator) → amendment ledger', async () => {
    const d = await h.inject('POST', `/v1/work-items/${wiId}/spec`, { token: 'tokA', body: spec(['AC-1', 'AC-2']) });
    expect(d.status).toBe(201);
    specId = d.json.specId;
    const put = await h.inject('PUT', `/v1/specs/${specId}/versions/1`, { token: 'tokA', body: { body: { ...spec().body, goal: 'Reset password by email or SMS' } } });
    expect(put.json.body.goal).toBe('Reset password by email or SMS');
    expect((await h.inject('POST', `/v1/specs/${specId}/versions/1:approve`, { token: 'tokV' })).status).toBe(403);
    const ap = await h.inject('POST', `/v1/specs/${specId}/versions/1:approve`, { token: 'tokA' });
    expect(ap.json).toMatchObject({ status: 'approved', signalled: true });
    expect(h.orchestrator.signals.at(-1)).toMatchObject({ name: 'spec_approved' });
    const am = await h.inject('POST', `/v1/specs/${specId}/amendments`, { token: 'tokA', body: { acId: 'AC-1', fromVersion: 1, afterText: 'AC-1 holds within 5 minutes', reason: 'clarified SLA' } });
    expect(am.status).toBe(201);
    expect(am.json).toMatchObject({ acId: 'AC-1', fromVersion: 1, toVersion: 2, kind: 'modified' });
    expect((await h.inject('GET', `/v1/specs/${specId}/versions/2`, { token: 'tokA' })).json.amendments).toHaveLength(1);
    expect((await h.inject('POST', `/v1/specs/${specId}/versions/1:nope`, { token: 'tokA' })).status).toBe(404);
  });

  it('policy bundle is code: view + typed settings (admin only); unknown keys refused', async () => {
    const v = await h.inject('GET', '/v1/policies/msn-default', { token: 'tokA' });
    expect(v.json.policies.map((p: { id: string }) => p.id)).toEqual(expect.arrayContaining(['builtin.shell-safety', 'builtin.redaction', 'platform.deny-db-drop']));
    expect((await h.inject('PUT', '/v1/policies/msn-default', { token: 'tokC', body: { settings: { maxToolCalls: 10 } } })).status).toBe(403);
    const put = await h.inject('PUT', '/v1/policies/msn-default', { token: 'tokA', body: { settings: { maxToolCalls: 10 }, expectedVersion: 0 } });
    expect(put.json).toMatchObject({ settingsVersion: 1, settings: { maxToolCalls: 10 } });
    expect((await h.inject('PUT', '/v1/policies/msn-default', { token: 'tokA', body: { settings: { script: 'allow' } } })).status).toBe(400);
  });

  it('KPIs report task completion and verified success side by side', async () => {
    const r = await h.inject('GET', '/v1/metrics/kpi?scope=tenant', { token: 'tokA' });
    expect(r.json.kpis).toHaveProperty('taskCompletionRate');
    expect(r.json.kpis).toHaveProperty('verifiedSuccessRate');
  });

  it('cancel requires a known custom method and signals the orchestrator', async () => {
    expect((await h.inject('POST', `/v1/work-items/${wiId}:explode`, { token: 'tokA', body: {} })).status).toBe(404);
    expect((await h.inject('POST', `/v1/work-items/${wiId}:cancel`, { token: 'tokA', body: {} })).status).toBe(400);
    expect((await h.inject('POST', `/v1/work-items/${wiId}:cancel`, { token: 'tokA', body: { reason: '   ' } })).status).toBe(400);
    expect((await h.inject('GET', '/v1/specs/sp_x/versions/abc', { token: 'tokA' })).status).toBe(400);
    const r = await h.inject('POST', `/v1/work-items/${wiId}:cancel`, { token: 'tokA', body: { reason: 'scope moved' } });
    expect(r.json.status).toBe('cancelled');
    expect(h.orchestrator.signals.at(-1)).toMatchObject({ name: 'cancel' });
  });

  it('tRPC: typed procedures with superjson and the same auth', async () => {
    const q = encodeURIComponent(JSON.stringify(superjson.serialize({ id: wiId })));
    const r = await h.inject('GET', `/trpc/workItems.get?input=${q}`, { token: 'tokA' });
    expect(r.status).toBe(200);
    expect(superjson.deserialize(r.json.result.data)).toMatchObject({ workItemId: wiId, status: 'cancelled' });
    expect((await h.inject('GET', `/trpc/workItems.get?input=${q}`)).status).toBe(401);
    expect((await h.inject('GET', `/trpc/workItems.get?input=${q}`, { token: 'tokB' })).status).toBe(404);
    const m = await h.inject('POST', '/trpc/projects.create', { token: 'tokV', body: superjson.serialize({ name: 'x' }) });
    expect(m.status).toBe(403);
  });
});
