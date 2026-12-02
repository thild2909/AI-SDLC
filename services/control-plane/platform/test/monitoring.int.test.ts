/**
 * Monitoring end to end against the real Postgres (migration 0034): ingest tokens, Alertmanager / Sentry / generic
 * webhooks, dedupe, sev1 → bug work item through the lifecycle intake (idempotent), human actions, health probe of a
 * local HTTP endpoint, RLS isolation between tenants.
 */
import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DB_URL, dbAvailable, startHarness, type Harness } from './app-harness.js';

const up = await dbAvailable() && await (async () => {
  const c = new pg.Client({ connectionString: DB_URL });
  try { await c.connect(); return (await c.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0034_monitoring.sql'`)).rowCount === 1; } catch { return false; } finally { await c.end().catch(() => undefined); }
})();

describe.skipIf(!up)('monitoring (Postgres, REST webhooks, incidents, bug intake, RLS)', () => {
  let h: Harness; let server: Server; let healthStatus = 200;
  let prj = ''; let envId = ''; let token = '';

  beforeAll(async () => {
    h = await startHarness();
    server = createServer((_req, res) => { res.statusCode = healthStatus; res.end('ok'); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    prj = `mon-${h.tenantA.slice(-10)}`;
    expect((await h.inject('POST', '/v1/projects', { token: 'tokA', body: { name: 'Shop', projectId: prj, defaultRiskFloor: 'T1' } })).status).toBe(201);
    const env = await h.inject('POST', '/v1/environments', { token: 'tokA', body: { projectId: prj, name: 'production', kind: 'production', driver: 'local-process',
      targetConfig: { command: ['app'], healthUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/health` } } });
    expect(env.status).toBe(201);
    envId = env.json.environmentId;
  });
  afterAll(async () => { server?.close(); await h?.close(); });

  it('ingest tokens are lead/admin only and shown once', async () => {
    expect((await h.inject('POST', '/v1/monitoring/ingest-tokens', { token: 'tokV', body: { projectId: prj, name: 'am' } })).status).toBe(403);
    const t = await h.inject('POST', '/v1/monitoring/ingest-tokens', { token: 'tokA', body: { projectId: prj, environmentId: envId, name: 'alertmanager' } });
    expect(t.status).toBe(201);
    token = t.json.token;
    expect(token).toMatch(/^msnmon\./);
    const list = await h.inject('GET', `/v1/monitoring/ingest-tokens?projectId=${prj}`, { token: 'tokA' });
    expect(list.json.items[0]).toMatchObject({ tokenId: t.json.tokenId, name: 'alertmanager' });
    expect(list.json.items[0].token).toBeUndefined();
  });

  it('webhooks need a credential; an Alertmanager sev1 alert opens an incident with RCA and files a bug work item once', async () => {
    const body = { alerts: [{ status: 'firing', labels: { alertname: 'InstanceDown', severity: 'critical' }, annotations: { summary: 'api instance down' }, startsAt: new Date().toISOString() }] };
    expect((await h.inject('POST', '/v1/monitoring/ingest/alertmanager', { body })).status).toBe(401);
    expect((await h.inject('POST', '/v1/monitoring/ingest/alertmanager', { body, token: 'msnmon.eA.mit_00000000000000000000000000.' + 'x'.repeat(43) })).status).toBe(401);
    const r = await h.inject('POST', '/v1/monitoring/ingest/alertmanager', { body, token });
    expect(r.status).toBe(202);
    expect(r.json.results[0]).toMatchObject({ action: 'opened', severity: 'sev1' });
    const id = r.json.results[0].incidentId;
    const again = await h.inject('POST', '/v1/monitoring/ingest/alertmanager', { body, headers: { 'x-msn-ingest-token': token } });
    expect(again.json.results[0]).toMatchObject({ action: 'updated', incidentId: id });

    const inc = await h.inject('GET', `/v1/incidents/${id}`, { token: 'tokV' });
    expect(inc.status).toBe(200);
    expect(inc.json).toMatchObject({ status: 'open', severity: 'sev1', classification: 'availability', environmentId: envId, signalCount: 2 });
    expect(inc.json.rca).toMatchObject({ recommendedAction: 'investigate', suspectedReleaseId: null });
    expect(inc.json.bugWorkItemId).toMatch(/^wi_/);
    const wi = await h.inject('GET', `/v1/work-items/${inc.json.bugWorkItemId}`, { token: 'tokA' });
    expect(wi.status).toBe(200);
    expect(wi.json).toMatchObject({ kind: 'incident', projectId: prj });
    expect(wi.json.description).toContain(id);
    // idempotent on demand
    const bug = await h.inject('POST', `/v1/incidents/${id}:createBug`, { token: 'tokA' });
    expect(bug.json).toMatchObject({ created: false, workItemId: inc.json.bugWorkItemId });
    expect(inc.json.events.map((e: { kind: string }) => e.kind)).toEqual(['opened', 'rca_proposed', 'bug_created']);

    // RBAC + RLS
    expect((await h.inject('POST', `/v1/incidents/${id}:acknowledge`, { token: 'tokV' })).status).toBe(403);
    expect((await h.inject('GET', `/v1/incidents/${id}`, { token: 'tokB' })).status).toBe(404);
    expect((await h.inject('GET', '/v1/incidents', { token: 'tokB' })).json.items).toHaveLength(0);
    // no suspected release ⇒ rollback refused
    expect((await h.inject('POST', `/v1/incidents/${id}:rollback`, { token: 'tokA', body: { reason: 'x' } })).status).toBe(400);
    expect((await h.inject('POST', `/v1/incidents/${id}:acknowledge`, { token: 'tokA' })).json.status).toBe('acknowledged');
    const res = await h.inject('POST', `/v1/incidents/${id}:resolve`, { token: 'tokA', body: { resolution: 'node replaced' } });
    expect(res.json).toMatchObject({ status: 'resolved', resolution: 'node replaced' });
  });

  it('Sentry (token in the query string) and generic signals via the service token', async () => {
    const s = await h.inject('POST', `/v1/monitoring/ingest/sentry?token=${encodeURIComponent(token)}`, { headers: { 'sentry-hook-resource': 'issue' },
      body: { action: 'created', data: { issue: { id: '77', title: 'TypeError in checkout', level: 'error', culprit: 'cart.ts' } } } });
    expect(s.status).toBe(202);
    expect(s.json.results[0]).toMatchObject({ action: 'opened', severity: 'sev3' });
    const g = await h.inject('POST', '/v1/monitoring/ingest/signals', { token: 'svc-secret', headers: { 'x-msn-tenant': h.tenantA },
      body: { project: prj, environment: 'production', kind: 'metric', name: 'checkout.p95_ms', value: 9000, threshold: 2000 } });
    expect(g.status).toBe(202);
    expect(g.json.results[0]).toMatchObject({ action: 'opened', severity: 'sev2' });
    expect((await h.inject('POST', '/v1/monitoring/ingest/signals', { token: 'tokV', body: { project: prj, environment: 'production', kind: 'log', name: 'x' } })).status).toBe(403);
    const list = await h.inject('GET', `/v1/incidents?projectId=${prj}&active=true`, { token: 'tokA' });
    expect(list.json.items.map((i: { severity: string }) => i.severity).sort()).toEqual(['sev2', 'sev3']);
    const sum = await h.inject('GET', `/v1/monitoring/summary?projectId=${prj}`, { token: 'tokA' });
    expect(sum.json).toMatchObject({ active: 2, byStatus: { open: 2, resolved: 1 } });
    const signals = await h.inject('GET', `/v1/monitoring/signals?projectId=${prj}`, { token: 'tokA' });
    expect(signals.json.items.length).toBeGreaterThanOrEqual(4);
  });

  it('health probe of the environment health URL writes the environment health', async () => {
    healthStatus = 503;
    const p = await h.inject('POST', `/v1/monitoring/environments/${envId}:probe`, { token: 'tokA' });
    expect(p.status).toBe(200);
    expect(p.json[0]).toMatchObject({ environmentId: envId, status: 'down' });
    const env = await h.inject('GET', `/v1/environments/${envId}`, { token: 'tokA' });
    expect(env.json.healthStatus).toBe('down');
    expect(env.json.healthDetail).toMatchObject({ source: 'monitoring_probe', httpStatus: 503 });
  });
});
