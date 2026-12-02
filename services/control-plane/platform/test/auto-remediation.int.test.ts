/**
 * Autonomous incident recovery settings + attempts against the real Postgres (migration 0058 §2): REST RBAC (viewer
 * reads, lead/admin opts in), default-off per environment, optimistic revision, RLS isolation, unique attempt per
 * incident. Skipped until 0058 (with the §2 tables) is applied.
 */
import 'reflect-metadata';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Db } from '../src/db/db.js';
import { PgRemediationStore, type RemediationRecord } from '../src/monitoring/remediation.js';
import { PgMonitoringStore } from '../src/monitoring/store.js';
import { DB_URL, dbAvailable, startHarness, type Harness } from './app-harness.js';

const up = await dbAvailable() && await (async () => {
  const c = new pg.Client({ connectionString: DB_URL });
  try {
    await c.connect();
    return (await c.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0058_audit_append_only.sql'`)).rowCount === 1
      && (await c.query(`SELECT to_regclass('monitoring.remediations') IS NOT NULL AS ok`)).rows[0]?.ok === true;
  } catch { return false; } finally { await c.end().catch(() => undefined); }
})();

describe.skipIf(!up)('auto-remediation (Postgres, REST, RLS)', () => {
  let h: Harness; let prj = ''; let envId = '';
  beforeAll(async () => {
    h = await startHarness();
    prj = `rem-${h.tenantA.slice(-10)}`;
    expect((await h.inject('POST', '/v1/projects', { token: 'tokA', body: { name: 'Shop', projectId: prj, defaultRiskFloor: 'T1' } })).status).toBe(201);
    const env = await h.inject('POST', '/v1/environments', { token: 'tokA', body: { projectId: prj, name: 'production', kind: 'production', driver: 'local-process', targetConfig: { command: ['app'], healthUrl: 'http://127.0.0.1:9/healthz' } } });
    expect(env.status, JSON.stringify(env.json)).toBe(201);
    envId = env.json.environmentId;
  });
  afterAll(async () => { await h?.close(); });

  it('settings default off; viewer cannot opt in; admin can (optimistic revision)', async () => {
    const list = await h.inject('GET', `/v1/monitoring/remediation/settings?projectId=${prj}`, { token: 'tokV' });
    expect(list.status).toBe(200);
    expect(list.json.items).toEqual([expect.objectContaining({ environmentId: envId, enabled: false, revision: 0 })]);
    const body = { environmentId: envId, enabled: true, minConfidence: 0.85, minSeverity: 'sev1', expectedRevision: 0 };
    expect((await h.inject('POST', '/v1/monitoring/remediation/settings', { token: 'tokV', body })).status).toBe(403);
    const ok = await h.inject('POST', '/v1/monitoring/remediation/settings', { token: 'tokA', body });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ enabled: true, minConfidence: 0.85, minSeverity: 'sev1', revision: 1 });
    expect((await h.inject('POST', '/v1/monitoring/remediation/settings', { token: 'tokA', body })).status).toBe(409);
    const again = await h.inject('GET', `/v1/monitoring/remediation/settings?projectId=${prj}`, { token: 'tokA' });
    expect(again.json.items[0]).toMatchObject({ enabled: true, revision: 1 });
    // another tenant sees nothing of it
    expect((await h.inject('GET', '/v1/monitoring/remediations', { token: 'tokB' })).json.items).toEqual([]);
  });

  it('attempt rows: unique per incident, rate-limit count, RLS', async () => {
    const db = new Db(DB_URL);
    try {
      const mon = new PgMonitoringStore(db); const store = new PgRemediationStore();
      const at = new Date().toISOString();
      const rec: RemediationRecord = {
        remediationId: `rem_${Date.now()}`, tenantId: h.tenantA, projectId: prj, environmentId: envId, incidentId: `inc_${Date.now()}`, releaseId: 'rel_x', deploymentId: null, workflowId: null,
        status: 'requested', confidence: 0.9, severity: 'sev1', gates: [{ gate: 'opted_in', passed: true, detail: 'on' }], policyDecisionId: 'pd_1', policyVerdict: 'allow', reason: 'r',
        inboxItemId: null, requestedAt: at, verifyBy: at, finishedAt: null, revision: 1,
      };
      expect(await mon.runInTx(h.tenantA, (ctx) => store.insert(ctx, rec))).toBe(true);
      expect(await mon.runInTx(h.tenantA, (ctx) => store.insert(ctx, { ...rec, remediationId: `${rec.remediationId}b` }))).toBe(false);
      expect(await mon.runInTx(h.tenantA, (ctx) => store.countSince(ctx, envId, new Date(Date.now() - 60_000).toISOString()))).toBe(1);
      const cur = (await mon.runInTx(h.tenantA, (ctx) => store.byIncident(ctx, rec.incidentId)))!;
      expect(cur.gates[0]).toMatchObject({ gate: 'opted_in' });
      expect(await mon.runInTx(h.tenantA, (ctx) => store.update(ctx, { ...cur, status: 'recovered' }, cur.revision))).toBe(true);
      expect(await mon.runInTx(h.tenantA, (ctx) => store.update(ctx, { ...cur, status: 'escalated' }, cur.revision))).toBe(false);
      expect(await mon.runInTx(h.tenantB, (ctx) => store.byIncident(ctx, rec.incidentId))).toBeNull();
      const listed = await h.inject('GET', `/v1/monitoring/remediations?projectId=${prj}`, { token: 'tokV' });
      expect(listed.json.items).toEqual([expect.objectContaining({ incidentId: rec.incidentId, status: 'recovered' })]);
    } finally { await db.close(); }
  });
});
