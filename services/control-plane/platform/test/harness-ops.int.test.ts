/**
 * Harness operations against the full Nest app and the compose Postgres (RLS): REST RBAC, cross-tenant isolation,
 * intervention + event logging of operator actions, budget control with an Inbox approval above the tier default,
 * and RLS on exec.harness_budget_requests. The harness-runner is replaced by FakeHarnessOpsClient (the Go side has its
 * own unit + integration tests; the gRPC client is tested against an in-process server in harness-ops.test.ts).
 */
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule, configureApp, createAdapter } from '../src/app.module.js';
import { FakeGuardClient } from '../src/clients/guard.client.js';
import { FakeOrchestratorClient } from '../src/clients/orchestrator.client.js';
import { testConfig } from '../src/config/config.js';
import { Db } from '../src/db/db.js';
import { PgEventStore } from '../src/events/event-store.js';
import { InMemoryOutboxSink } from '../src/events/outbox.js';
import { InterventionLogger } from '../src/inbox/interventions.js';
import { FakeHarnessOpsClient } from '../src/harness-ops/fake.client.js';
import { HARNESS_OPS_CLIENT } from '../src/harness-ops/harness-ops.module.js';
import { TIER_BUDGET } from '../src/harness-ops/tier-defaults.js';
import { WorkflowService } from '../src/work/workflows.service.js';
import { GUARD_CLIENT, ORCHESTRATOR_CLIENT, OUTBOX_SINK, PLATFORM_CONFIG } from '../src/tokens.js';
import { DB_URL, dbAvailable, spec } from './app-harness.js';
import { descriptor, uniqueTenant } from './helpers.js';

const ok = await dbAvailable();

describe.skipIf(!ok)('harness-ops (REST + Postgres)', () => {
  let app: NestFastifyApplication;
  const ta = uniqueTenant('ha'); const tb = uniqueTenant('hb');
  const harness = new FakeHarnessOpsClient();
  let taskId = '';
  const inject = async (method: string, url: string, token?: string, body?: unknown) => {
    const res = await app.getHttpAdapter().getInstance().inject({
      method: method as 'GET', url, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    let json: any; try { json = JSON.parse(res.body); } catch { json = undefined; }
    return { status: res.statusCode, json };
  };

  beforeAll(async () => {
    const cfg = testConfig({
      MSN_DATABASE_URL: DB_URL, MSN_PLATFORM_GRPC_PORT: '0', MSN_PLATFORM_GRPC_HOST: '127.0.0.1', MSN_BLOB_FS_ROOT: mkdtempSync(join(tmpdir(), 'msn-hops-')),
      MSN_AUTH_DEV_TOKENS: [`tokL=${ta}:lena:lead`, `tokA=${ta}:abe:admin|approver`, `tokP=${ta}:pia:approver`, `tokM=${ta}:max:member`, `tokV=${ta}:vic:viewer`, `tokB=${tb}:bob:admin|approver`].join(','),
    });
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PLATFORM_CONFIG).useValue(cfg)
      .overrideProvider(GUARD_CLIENT).useValue(new FakeGuardClient())
      .overrideProvider(ORCHESTRATOR_CLIENT).useValue(new FakeOrchestratorClient())
      .overrideProvider(OUTBOX_SINK).useValue(new InMemoryOutboxSink())
      .overrideProvider(HARNESS_OPS_CLIENT).useValue(harness)
      .compile();
    app = mod.createNestApplication<NestFastifyApplication>(createAdapter(), { logger: false });
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    // a real task (T1) for budget scopes: project → work item → approved spec → plan
    const prj = `hops-${ta.slice(-8)}`;
    expect((await inject('POST', '/v1/projects', 'tokA', { name: 'Ops', projectId: prj, defaultRiskFloor: 'T1' })).status).toBe(201);
    const wi = await inject('POST', '/v1/work-items', 'tokA', { projectId: prj, kind: 'feature', title: 'Budgeted work', riskTier: 'T1' });
    const sp = await inject('POST', `/v1/work-items/${wi.json.workItemId}/spec`, 'tokA', spec());
    expect((await inject('POST', `/v1/specs/${sp.json.specId}/versions/1:approve`, 'tokA')).status).toBeLessThan(300);
    const plan = await app.get(WorkflowService).upsertPlan(ta, descriptor(ta, wi.json.workItemId, sp.json.specId), { kind: 'orchestrator', id: 'o' });
    taskId = plan.tasks.find((t) => t.nodeId === 'impl')!.taskId;
    harness.add(ta, 'hs_a', { taskId, workItemId: wi.json.workItemId });
    harness.add(ta, 'hs_paused', { taskId, workItemId: wi.json.workItemId, state: 'paused' });
    harness.add(tb, 'hs_b');
  });
  afterAll(async () => { await app?.close(); });

  it('reads are open to every role; tenant B gets 404 on tenant A sessions', async () => {
    const list = await inject('GET', '/v1/harness/sessions?states=running,paused', 'tokV');
    expect(list.status).toBe(200);
    expect(list.json.items.map((s: { sessionId: string }) => s.sessionId).sort()).toEqual(['hs_a', 'hs_paused']);
    expect((await inject('GET', '/v1/harness/sessions/hs_a', 'tokV')).json).toMatchObject({ summary: { sessionId: 'hs_a' }, operator: { canSteer: true } });
    expect((await inject('GET', '/v1/harness/sessions/hs_a', 'tokB')).status).toBe(404);
    expect((await inject('GET', '/v1/harness/sessions/hs_a/events?after=0', 'tokB')).status).toBe(404);
    expect((await inject('GET', '/v1/harness/sessions', 'tokB')).json.items.map((s: { sessionId: string }) => s.sessionId)).toEqual(['hs_b']);
    expect((await inject('GET', '/v1/harness/sessions')).status).toBe(401);
    expect((await inject('GET', '/v1/harness/runner', 'tokV')).json).toMatchObject({ runnerId: 'r1' });
    const m = await inject('GET', '/v1/harness/policies/matrix', 'tokV');
    expect(m.json.rows.find((r: { key: string }) => r.key === 'SE3').cells.map((c: { verdict: string }) => c.verdict)).toEqual(['ask', 'ask', 'ask', 'ask', 'deny']);
    expect((await inject('GET', '/v1/harness/approval-points', 'tokV')).json.points.length).toBeGreaterThan(5);
    expect((await inject('GET', '/v1/harness/sessions?states=bogus', 'tokV')).status).toBe(400);
  });

  it('operator actions need lead/admin and are logged as interventions + events', async () => {
    expect((await inject('POST', '/v1/harness/sessions/hs_a:steer', 'tokV', { message: 'x' })).status).toBe(403);
    expect((await inject('POST', '/v1/harness/sessions/hs_a:steer', 'tokM', { message: 'x' })).status).toBe(403);
    expect((await inject('POST', '/v1/harness/sessions/hs_a:steer', 'tokP', { message: 'x' })).status).toBe(403);
    expect((await inject('POST', '/v1/harness/sessions/hs_a:steer', 'tokB', { message: 'x' })).status).toBe(404);
    const r = await inject('POST', '/v1/harness/sessions/hs_a:steer', 'tokL', { message: 'reuse the validator in src/lib', reasonCode: 'AGENT_WRONG_APPROACH' });
    expect(r.status).toBe(201);
    const ivId = r.json.interventionId as string;
    expect(harness.calls.find((c) => c.method === 'steer')!.args[1]).toBe(`user:lena#${ivId}`);
    const ivs = await app.get(InterventionLogger).list(ta, { taskId });
    expect(ivs).toEqual(expect.arrayContaining([expect.objectContaining({ interventionId: ivId, type: 'steering', actor: 'user:lena', reasonCode: 'AGENT_WRONG_APPROACH' })]));
    const evs = await app.get(PgEventStore).query(ta, { taskId });
    expect(evs.map((e) => e.eventType)).toEqual(expect.arrayContaining(['intervention.recorded', 'harness.operator_action']));
    expect(await app.get(InterventionLogger).list(tb, {})).toEqual([]);
    // resume: no live newer lease ⇒ refused (409) with the request path suggested; the request itself works
    const res = await inject('POST', '/v1/harness/sessions/hs_paused:resume', 'tokL', { reason: 'continue please' });
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('STALE_FENCING_TOKEN');
    const rr = await inject('POST', '/v1/harness/sessions/hs_paused:resume-from-checkpoint', 'tokA', { checkpointId: 'cp_2', reason: 'approved offline' });
    expect(rr.status).toBe(201);
    expect(rr.json).toMatchObject({ status: 'pending', checkpointId: 'cp_2' });
    expect((await inject('POST', '/v1/harness/sessions/hs_a:explode', 'tokL', {})).status).toBe(404);
    expect((await inject('POST', '/v1/harness/sessions/hs_a:cancel', 'tokL', {})).status).toBe(400); // reason required
  });

  it('budget control: within default applies, above default waits for an approver (≠ requester), RLS on requests', async () => {
    expect((await inject('PUT', `/v1/harness/budgets/task/${taskId}`, 'tokV', { limits: { usd: 1 }, reason: 'cheaper run' })).status).toBe(403);
    expect((await inject('PUT', `/v1/harness/budgets/task/${taskId}`, 'tokB', { limits: { usd: 1 }, reason: 'cheaper run' })).status).toBe(404);
    const low = await inject('PUT', `/v1/harness/budgets/task/${taskId}`, 'tokL', { limits: { usd: 5, tokens: 300_000 }, reason: 'small change' });
    expect(low.status).toBe(200);
    expect(low.json).toMatchObject({ status: 'applied', view: { budget: { limits: { usd: 5, tokens: 300_000 } }, tierDefault: TIER_BUDGET.T1, riskTier: 'T1' } });
    const high = await inject('PUT', `/v1/harness/budgets/task/${taskId}`, 'tokL', { limits: { usd: 20 }, reason: 'needs a frontier model' });
    expect(high.json).toMatchObject({ status: 'pending_approval', aboveDefault: ['usd'] });
    const itemId = high.json.request.inboxItemId as string;
    expect((await inject('GET', `/v1/harness/budgets/task/${taskId}`, 'tokV')).json).toMatchObject({ budget: { limits: { usd: 5 } }, pending: { inboxItemId: itemId } });
    expect((await inject('POST', `/v1/inbox/${itemId}:decide`, 'tokP', { decision: 'approve', rationale: 'cost justified', packageHash: high.json.request.packageHash })).status).toBeLessThan(300);
    // applied by the approval.decided hook or, at the latest, by the next read
    let v: any;
    for (let i = 0; i < 20; i++) { v = (await inject('GET', `/v1/harness/budgets/task/${taskId}`, 'tokV')).json; if (v.budget.limits.usd === 20) break; await new Promise((r) => setTimeout(r, 100)); }
    expect(v).toMatchObject({ budget: { limits: { usd: 20, tokens: 300_000 } }, pending: null, history: [{ status: 'applied' }, ] });
    const evs = await app.get(PgEventStore).query(ta, { taskId });
    expect(evs.map((e) => e.eventType)).toEqual(expect.arrayContaining(['budget.limits_changed', 'harness.budget_change_requested', 'harness.budget_changed']));
    const db = app.get(Db);
    const other = await db.withTenant(tb, (tx) => tx.query('SELECT count(*)::int AS n FROM exec.harness_budget_requests'));
    expect(other.rows[0]).toEqual({ n: 0 });
    const mine = await db.withTenant(ta, (tx) => tx.query('SELECT count(*)::int AS n FROM exec.harness_budget_requests'));
    expect((mine.rows[0] as { n: number }).n).toBeGreaterThan(0);
    await expect(db.withTenant(tb, (tx) => tx.query(`INSERT INTO exec.harness_budget_requests (request_id, tenant_id, scope_kind, scope_id, risk_tier, current_limits, proposed_limits, tier_default, reason, requested_by, approval_id, inbox_item_id, package_hash, status)
      VALUES ('req_x', $1, 'task', 't', 'T1', '{}', '{}', '{}', 'r', 'u', 'a', 'i', 'h', 'pending')`, [ta]))).rejects.toBeTruthy();
    expect((await inject('GET', '/v1/harness/budgets', 'tokB')).json.budgets).toEqual([]);
  });

  it('tRPC harness.* uses the same RBAC', async () => {
    const enc = (v: unknown) => encodeURIComponent(JSON.stringify({ json: v }));
    expect((await inject('GET', `/trpc/harness.sessions.get?input=${enc({ sessionId: 'hs_a' })}`, 'tokV')).status).toBe(200);
    expect((await inject('POST', '/trpc/harness.actions.pause', 'tokV', { json: { sessionId: 'hs_a', reason: 'inspect it' } })).status).toBe(403);
    expect((await inject('GET', `/trpc/harness.sessions.get?input=${enc({ sessionId: 'hs_a' })}`, 'tokB')).status).toBe(404);
  });
});
