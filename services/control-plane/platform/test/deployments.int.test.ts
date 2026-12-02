/**
 * Deployments end to end against the real Postgres: REST + tRPC (RBAC), gRPC ReleaseService driven the way the Go
 * ReleaseWorkflow drives it (pre-checks → Inbox approval with the 2-person rule → deploy → verification evidence →
 * released / automatic + manual rollback), G6 for a T3 work item passing only with production evidence, events, RLS.
 */
import 'reflect-metadata';
import * as grpc from '@grpc/grpc-js';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule, configureApp, createAdapter } from '../src/app.module.js';
import { ApiFacade } from '../src/api/facade.js';
import { FakeGuardClient } from '../src/clients/guard.client.js';
import { FakeOrchestratorClient } from '../src/clients/orchestrator.client.js';
import { testConfig } from '../src/config/config.js';
import { Db } from '../src/db/db.js';
import { DEPLOYMENT_TRIAGE_CLIENT, RELEASE_ORCHESTRATOR_CLIENT } from '../src/deployments/deployments.module.js';
import { FakeReleaseOrchestratorClient } from '../src/deployments/orchestrator.client.js';
import { FakeDeploymentTriageClient } from '../src/deployments/triage.js';
import { PgEventStore } from '../src/events/event-store.js';
import { InMemoryOutboxSink } from '../src/events/outbox.js';
import { loadProtos, serviceCtor } from '../src/grpc/proto.js';
import { InboxService } from '../src/inbox/inbox.service.js';
import { GrpcHost } from '../src/modules.js';
import { createCaller } from '../src/trpc/router.js';
import { GUARD_CLIENT, ORCHESTRATOR_CLIENT, OUTBOX_SINK, PLATFORM_CONFIG } from '../src/tokens.js';
import { DB_URL, dbAvailable } from './app-harness.js';
import { uniqueTenant } from './helpers.js';

const up = await dbAvailable() && await (async () => {
  const db = new Db(DB_URL, 'aeip_app', 1);
  try { return (await db.pool.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0019_deployments.sql'`)).rowCount === 1; } catch { return false; } finally { await db.close(); }
})();

const DIGEST = (c: string) => `sha256:${c.repeat(64)}`;
const T3_TASK_GATES = ['G1', 'G2', 'G3', 'G4', 'GD'];
const T1_TASK_GATES = ['G1', 'G2', 'G3'];

describe.skipIf(!up)('deployments (Postgres, REST, tRPC, gRPC ReleaseService)', () => {
  let app: NestFastifyApplication; let rel: FakeReleaseOrchestratorClient; const triage = new FakeDeploymentTriageClient(); let db: Db; let events: PgEventStore; let inbox: InboxService;
  let rs: grpc.Client; let ev: grpc.Client; let facade: ApiFacade;
  const A = uniqueTenant('dpa'); const B = uniqueTenant('dpb');
  const prj = `shop-${A.slice(-10)}`;
  let wiT3 = ''; let wiT1 = '';

  const inject = async (method: string, url: string, token?: string, body?: unknown) => {
    const res = await app.getHttpAdapter().getInstance().inject({ method: method as 'GET', url, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { payload: JSON.stringify(body) } : {}) });
    let json: any; try { json = JSON.parse(res.body); } catch { json = undefined; }
    return { status: res.statusCode, json };
  };
  const call = <T = any>(c: grpc.Client, m: string, req: unknown) => new Promise<T>((resolve, reject) => (c as unknown as Record<string, Function>)[m]!.call(c, req, new grpc.Metadata(), { deadline: Date.now() + 15_000 }, (e: unknown, r: T) => (e ? reject(e) : resolve(r))));
  const trpc = (tenantId: string, id: string, roles: string[]) => createCaller({ facade, auth: { tenantId, principal: { id, kind: 'human', roles }, roles, kind: 'user', subject: id } });
  const ok = (r: { code?: string }) => expect(r.code ?? 'ERROR_CODE_UNSPECIFIED').toBe('ERROR_CODE_UNSPECIFIED');

  /** A work item that went through the lifecycle: completed plan tasks with passing task gates (fixture rows). */
  async function workItem(tenantId: string, id: string, tier: 'T1' | 'T3', status: 'releasing' | 'done' | 'in_progress', gates: string[]) {
    await db.withTenant(tenantId, async (tx) => {
      await tx.query(`INSERT INTO work.work_items (work_item_id, tenant_id, project_id, kind, title, risk_tier, risk_decided_by, autonomy, status, created_by) VALUES ($1,$2,$3,'feature',$4,$5,'human','L1',$6,'user:ann')`, [id, tenantId, prj, `Feature ${id}`, tier, status]);
      await tx.query(`INSERT INTO work.workflows (workflow_id, tenant_id, work_item_id, spec_id, spec_version, descriptor, profile_hash, temporal_workflow_id, status) VALUES ($1,$2,$3,$4,1,'{}'::jsonb,'h',$5,'completed')`, [`wf_${id}`, tenantId, id, `ext:${id}`, `wi-${tenantId}-${id}`]);
      await tx.query(`INSERT INTO work.tasks (task_id, tenant_id, workflow_id, work_item_id, node_id, title, node_kind, role, side_effect_class, effect_policy, status, verification_status, budget, gate_summary)
        VALUES ($1,$2,$3,$4,'impl','Implement','agent','developer','SE2','{"kind":"side_effect_free"}'::jsonb,'completed','verified','{}'::jsonb,'{}'::jsonb)`, [`t_${id}`, tenantId, `wf_${id}`, id]);
      for (const g of gates) await tx.query(`INSERT INTO evidence.gate_results (gate_result_id, tenant_id, task_id, work_item_id, gate, status, evidence_ids, evidence_versions) VALUES ($1,$2,$3,$4,$5,'passed','{}','{}'::jsonb)`, [`gr_${id}_${g}`, tenantId, `t_${id}`, id, g]);
    });
  }

  beforeAll(async () => {
    const cfg = testConfig({
      MSN_DATABASE_URL: DB_URL, MSN_PLATFORM_GRPC_PORT: '0', MSN_PLATFORM_GRPC_HOST: '127.0.0.1', MSN_BLOB_FS_ROOT: mkdtempSync(join(tmpdir(), 'msn-dep-')),
      MSN_AUTH_DEV_TOKENS: [`tokA=${A}:ann:admin|approver`, `tokC=${A}:carl:approver`, `tokD=${A}:dora:approver`, `tokM=${A}:mia:member`, `tokV=${A}:vic:viewer`, `tokB=${B}:bob:admin|approver`].join(','),
    });
    rel = new FakeReleaseOrchestratorClient();
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PLATFORM_CONFIG).useValue(cfg).overrideProvider(GUARD_CLIENT).useValue(new FakeGuardClient())
      .overrideProvider(ORCHESTRATOR_CLIENT).useValue(new FakeOrchestratorClient()).overrideProvider(OUTBOX_SINK).useValue(new InMemoryOutboxSink())
      .overrideProvider(RELEASE_ORCHESTRATOR_CLIENT).useValue(rel).overrideProvider(DEPLOYMENT_TRIAGE_CLIENT).useValue(triage).compile();
    app = mod.createNestApplication<NestFastifyApplication>(createAdapter(), { logger: false });
    await configureApp(app); await app.init(); await app.getHttpAdapter().getInstance().ready();
    db = app.get(Db); events = app.get(PgEventStore); inbox = app.get(InboxService); facade = app.get(ApiFacade);
    const protos = loadProtos(cfg.MSN_PROTO_DIR); const port = app.get(GrpcHost).server.boundPort;
    rs = new (serviceCtor(protos, 'msn.platform.v1.ReleaseService'))(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
    ev = new (serviceCtor(protos, 'msn.platform.v1.EvidenceService'))(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
    expect((await inject('POST', '/v1/projects', 'tokA', { name: 'Shop', projectId: prj })).status).toBe(201);
    wiT3 = `wi_${A.slice(-8)}_t3`; wiT1 = `wi_${A.slice(-8)}_t1`;
    await workItem(A, wiT3, 'T3', 'releasing', T3_TASK_GATES);
    await workItem(A, wiT1, 'T1', 'done', T1_TASK_GATES);
    await workItem(A, `${wiT1}_wip`, 'T1', 'in_progress', T1_TASK_GATES);
    // the work-item release approval the orchestrator requested before `releasing` (G5 for T3 needs `release`)
    const { approval } = await inbox.requestApproval(A, { requestedBy: 'system:orchestrator', workItemId: wiT3, package: { action: `release:${wiT3}`, sideEffectClass: 'SE3', impact: { summary: 'release' } } });
    await inbox.decideApproval(A, approval.approvalId, { approver: { id: 'carl', kind: 'human', roles: ['approver'] }, decision: 'approved', rationale: 'ok', packageHash: approval.packageHash });
  });
  afterAll(async () => { rs?.close(); ev?.close(); await app?.close(); });

  let staging = ''; let production = '';
  it('environments: lead/admin create with a target config validated by the schema stored in the DB; viewers/members cannot', async () => {
    const schemas = await inject('GET', '/v1/deploy/target-schemas', 'tokV');
    expect(schemas.json.map((s: { driver: string }) => s.driver)).toEqual(expect.arrayContaining(['local-process', 'noop']));
    const bad = await inject('POST', '/v1/environments', 'tokA', { projectId: prj, name: 'local', kind: 'development', driver: 'local-process', targetConfig: { command: [], extra: true } });
    expect(bad.status).toBe(400);
    expect(bad.json.detail).toContain('config.healthUrl: is required');
    expect(bad.json.detail).toContain('config.extra: is not allowed');
    expect((await inject('POST', '/v1/environments', 'tokA', { projectId: prj, name: 'x', kind: 'custom', driver: 'k8s' })).json.reason).toBe('UNKNOWN_DRIVER');
    expect((await inject('POST', '/v1/environments', 'tokM', { projectId: prj, name: 'staging', kind: 'staging', driver: 'noop' })).status).toBe(403);
    expect((await inject('POST', '/v1/environments', 'tokV', { projectId: prj, name: 'staging', kind: 'staging', driver: 'noop' })).status).toBe(403);
    const s = await inject('POST', '/v1/environments', 'tokA', { projectId: prj, name: 'staging', kind: 'staging', driver: 'noop', targetConfig: { outcome: 'succeed', logLines: 2 } });
    expect(s.status).toBe(201);
    staging = s.json.environmentId;
    const p = await trpc(A, 'ann', ['admin']).deployments.environments.create({ projectId: prj, name: 'production', kind: 'production', driver: 'local-process', description: 'prod',
      targetConfig: { command: ['deploy.cmd'], healthUrl: 'http://127.0.0.1:9/healthz', undeployCommand: ['stop.cmd'], smoke: [{ name: 'home', url: 'http://127.0.0.1:9/' }], canary: { windowSec: 30, intervalSec: 5, minSuccessRatio: 0.95, maxP95Ms: 800 } },
      protection: { requiredApprovers: 2, maxTier: 'T4', freezeWindows: [] } });
    production = p.environmentId;
    expect(p).toMatchObject({ position: 1, kind: 'production', healthStatus: 'unknown' });
    await expect(trpc(A, 'ann', ['admin']).deployments.environments.create({ projectId: prj, name: 'prod2', kind: 'production', driver: 'noop' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const upd = await inject('PUT', `/v1/environments/${staging}`, 'tokA', { expectedRevision: 1, description: 'pre-prod' });
    expect(upd.json).toMatchObject({ revision: 2, description: 'pre-prod' });
    expect((await inject('PUT', `/v1/environments/${staging}`, 'tokA', { expectedRevision: 1, description: 'stale' })).status).toBe(409);
    const list = await inject('GET', `/v1/environments?projectId=${prj}`, 'tokV');
    expect(list.json.items.map((e: { name: string }) => e.name)).toEqual(['staging', 'production']);
  });

  let relId = '';
  it('releases: created from releasable work items only (member+); viewers cannot', async () => {
    const cands = await trpc(A, 'vic', ['viewer']).deployments.candidates({ projectId: prj });
    expect(cands.map((c) => c.workItemId).sort()).toEqual([wiT1, wiT3].sort());
    expect((await inject('POST', '/v1/releases', 'tokV', { projectId: prj, version: '1.0.0', title: 'x', workItemIds: [wiT1] })).status).toBe(403);
    const notReady = await inject('POST', '/v1/releases', 'tokM', { projectId: prj, version: '1.0.0', title: 'x', workItemIds: [`${wiT1}_wip`] });
    expect(notReady.json).toMatchObject({ status: 400, reason: 'NOT_RELEASABLE' });
    const r = await inject('POST', '/v1/releases', 'tokM', { projectId: prj, version: '1.0.0', title: 'Password reset', workItemIds: [wiT3, wiT1], artifacts: [{ name: 'web', digest: DIGEST('a') }] });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ status: 'draft', maxTier: 'T3', workItems: expect.arrayContaining([expect.objectContaining({ workItemId: wiT3, state: 'included' })]) });
    relId = r.json.releaseId;
    expect((await inject('POST', '/v1/releases', 'tokM', { projectId: prj, version: '1.0.0', title: 'dup', workItemIds: [wiT1] })).json.reason).toBe('DUPLICATE_VERSION');
    const edited = await trpc(A, 'mia', ['member']).deployments.releases.update({ id: relId, notes: 'first cut' });
    expect(edited.notes).toBe('first cut');
  });

  const runOnce = async (envId: string, approvers: string[]) => {
    const sub = await inject('POST', `/v1/releases/${relId}:submit`, 'tokA', { environmentId: envId });
    expect(sub.status, JSON.stringify(sub.json)).toBe(200);
    const dep = sub.json.currentDeploymentId as string;
    expect(rel.started.at(-1)).toMatchObject({ releaseId: relId, deploymentId: dep, scope: { tenantId: A } });
    const plan = await call(rs, 'PrepareRelease', { tenantId: A, releaseId: relId, deploymentId: dep });
    expect(plan).toMatchObject({ ready: true, requiredApprovals: 2, maxTier: 'T3', driver: expect.any(String) });
    const ap = await call(rs, 'RequestReleaseApproval', { tenantId: A, releaseId: relId, deploymentId: dep });
    expect(ap).toMatchObject({ requiredApprovals: 2, autoApproved: false });
    expect(await call(rs, 'RequestReleaseApproval', { tenantId: A, releaseId: relId, deploymentId: dep })).toMatchObject({ inboxItemId: ap.inboxItemId }); // idempotent
    return { dep, plan, ap };
  };

  it('promotion order: production refuses a release that staging does not run yet', async () => {
    const r = await inject('POST', `/v1/releases/${relId}:submit`, 'tokA', { environmentId: production });
    expect(r.status).toBe(400);
    expect(r.json.detail).toContain('promotion order: release it to staging first');
  });

  it('staging run: 2-person rule via the Inbox (requester excluded), deploy, verification evidence, released; G6 for T3 still blocked', async () => {
    const { dep, ap } = await runOnce(staging, []);
    // the submitter (ann) cannot approve; one approver is not enough
    expect((await inject('POST', `/v1/releases/${relId}:approve`, 'tokA', { decision: 'approve', rationale: 'lgtm' })).status).toBe(403);
    expect((await inject('POST', `/v1/releases/${relId}:approve`, 'tokM', { decision: 'approve', rationale: 'lgtm' })).status).toBe(403);
    const first = await inject('POST', `/v1/releases/${relId}:approve`, 'tokC', { decision: 'approve', rationale: 'risk ok' });
    expect(first.json).toMatchObject({ awaitingSecondApprover: true, status: 'open' });
    expect(rel.signals).toHaveLength(0);
    expect(await call(rs, 'GetReleaseApproval', { tenantId: A, approvalId: ap.approvalId })).toMatchObject({ decision: 'pending', approvers: ['user:carl'], requiredApprovals: 2 });
    expect((await inject('POST', `/v1/releases/${relId}:approve`, 'tokC', { decision: 'approve', rationale: 'again' })).status).toBe(403); // same person twice
    // the second approver decides through the platform Inbox (same path as the console inbox)
    expect((await inject('POST', `/v1/inbox/${ap.inboxItemId}:decide`, 'tokD', { decision: 'approve', rationale: 'second pair of eyes' })).json).toMatchObject({ status: 'decided', awaitingSecondApprover: false });
    expect(rel.signals.at(-1)).toMatchObject({ name: 'approval_decided', ref: { workflowId: `rel-${A}-${dep}` }, payload: { approved: true, inbox_item_id: ap.inboxItemId, approval_id: ap.approvalId }, actor: 'user:dora' });
    expect(await call(rs, 'GetReleaseApproval', { tenantId: A, approvalId: ap.approvalId })).toMatchObject({ decision: 'approved', approvers: ['user:carl', 'user:dora'] });

    for (const to of ['approved', 'deploying']) ok(await call(rs, 'TransitionRelease', { tenantId: A, releaseId: relId, deploymentId: dep, to, actor: 'system:orchestrator' }));
    ok(await call(rs, 'TransitionRelease', { tenantId: A, releaseId: relId, deploymentId: dep, to: 'deploying' })); // idempotent
    expect((await call(rs, 'TransitionRelease', { tenantId: A, releaseId: relId, deploymentId: dep, to: 'released' })).code).toBe('ERROR_CODE_BAD_INPUT'); // must verify first
    ok(await call(rs, 'AppendDeploymentLogs', { tenantId: A, deploymentId: dep, lines: [{ seq: 0, at: new Date().toISOString(), stream: 'stdout', line: 'deploying 1.0.0\u001b[0m' }, { seq: 1, stream: 'stderr', line: 'warn' }] }));
    ok(await call(rs, 'AppendDeploymentLogs', { tenantId: A, deploymentId: dep, lines: [{ seq: 1, stream: 'stderr', line: 'dup ignored' }] }));
    ok(await call(rs, 'TransitionRelease', { tenantId: A, releaseId: relId, deploymentId: dep, to: 'verifying' }));
    const smoke = await call(rs, 'RecordProductionEvidence', { tenantId: A, deploymentId: dep, kind: 'smoke', passed: true, examined: 1, total: 1, summary: '1/1 smoke checks', observations: { fields: {} } });
    expect(smoke).toMatchObject({ method: 'smoke', workItemIds: expect.arrayContaining([wiT3, wiT1]) });
    expect((await call(rs, 'RecordProductionEvidence', { tenantId: A, deploymentId: dep, kind: 'canary', passed: true, examined: 6, total: 6, summary: '6/6' })).method).toBe('preprod_canary');
    ok(await call(rs, 'TransitionRelease', { tenantId: A, releaseId: relId, deploymentId: dep, to: 'released' }));

    const logs = await inject('GET', `/v1/deployments/${dep}/logs`, 'tokV');
    expect(logs.json.lines.slice(0, 2)).toEqual([expect.objectContaining({ seq: 0, line: 'deploying 1.0.0[0m', stream: 'stdout' }), expect.objectContaining({ seq: 1, line: 'warn', stream: 'stderr' })]);
    const g6 = await call(ev, 'EvaluateGates', { scope: { tenantId: A }, workItemId: wiT3, gates: ['G6'] });
    expect(g6.gates[0]).toMatchObject({ gate: 'G6', status: 'blocked' });
    expect(g6.gates[0].reasons.join(' ')).toContain('no passing production telemetry/canary/smoke evidence');
    const board = await trpc(A, 'vic', ['viewer']).deployments.board({ projectId: prj });
    expect(board.environments.find((e) => e.environment.name === 'staging')).toMatchObject({ current: { releaseId: relId, version: '1.0.0' }, environment: { healthStatus: 'healthy' }, active: null });
  });

  it('production run: production evidence (smoke, canary, telemetry) makes G5/G6 pass for the T3 work item → done', async () => {
    const { dep, plan, ap } = await runOnce(production, []);
    expect(plan).toMatchObject({ production: true, rollbackPlan: { strategy: 'undeploy' } });
    await inject('POST', `/v1/releases/${relId}:approve`, 'tokC', { decision: 'approve', rationale: 'ok' });
    await trpc(A, 'dora', ['approver']).deployments.releases.decide({ id: relId, decision: 'approve', rationale: 'ok too' });
    expect(rel.signals.at(-1)).toMatchObject({ payload: { approved: true, inbox_item_id: ap.inboxItemId } });
    for (const to of ['approved', 'deploying', 'verifying']) ok(await call(rs, 'TransitionRelease', { tenantId: A, releaseId: relId, deploymentId: dep, to }));
    for (const kind of ['smoke', 'canary', 'telemetry']) {
      const r = await call(rs, 'RecordProductionEvidence', { tenantId: A, deploymentId: dep, kind, passed: true, examined: 6, total: 6, summary: `${kind} ok`, observations: { fields: { p95_ms: { numberValue: 120 } } } });
      expect(r.method).toBe(kind === 'smoke' ? 'production_smoke' : kind);
    }
    ok(await call(rs, 'TransitionRelease', { tenantId: A, releaseId: relId, deploymentId: dep, to: 'released' }));
    const g = await call(ev, 'EvaluateGates', { scope: { tenantId: A }, workItemId: wiT3, gates: ['G5', 'G6'] });
    expect(g.gates.map((x: { gate: string; status: string }) => `${x.gate}:${x.status}`)).toEqual(['G5:passed', 'G6:passed']);
    expect(g.gates[1].proofLevel).toBe('PROOF_LEVEL_P4');
    const fin = await call(rs, 'FinalizeWorkItems', { tenantId: A, deploymentId: dep, workItemIds: [wiT3, wiT1, 'wi_other'] });
    expect(fin.items).toEqual([
      expect.objectContaining({ workItemId: wiT3, status: 'done' }), expect.objectContaining({ workItemId: wiT1, status: 'done', reason: 'work item is done' }), expect.objectContaining({ workItemId: 'wi_other', status: 'unknown' }),
    ]);
    const detail = await trpc(A, 'vic', ['viewer']).deployments.releases.get({ id: relId });
    expect(detail.status).toBe('released');
    expect(detail.evidence.filter((e) => e.production).map((e) => e.method).sort()).toEqual(['canary', 'production_smoke', 'telemetry']);
    expect(detail.workItems.find((w) => w.workItemId === wiT3)).toMatchObject({ workItemStatus: 'done', state: 'released', gates: { G6: { status: 'passed' } } });
    expect(detail.approvals).toHaveLength(2);
    expect(detail.approvals[0]).toMatchObject({ decision: 'approved', requiredApprovals: 2, decisions: [expect.objectContaining({ approver: 'user:carl' }), expect.objectContaining({ approver: 'user:dora' })] });
    expect(detail.runningOn.map((e) => e.name).sort()).toEqual(['production', 'staging']);
    const types = (await events.query(A)).map((e) => e.eventType);
    for (const t of ['environment.created', 'release.created', 'release.submitted', 'release.approval_requested', 'release.status_changed', 'deployment.started', 'deployment.succeeded', 'deployment.evidence_recorded']) expect(types).toContain(t);
    expect((await events.verifyChain(A)).ok).toBe(true);
  });

  it('manual one-click rollback with the recorded plan (approver only) → RollbackWorkflow records', async () => {
    expect((await inject('POST', `/v1/releases/${relId}:rollback`, 'tokM', { environmentId: production, reason: 'errors' })).status).toBe(403);
    const r = await inject('POST', `/v1/releases/${relId}:rollback`, 'tokC', { environmentId: production, reason: 'error rate up' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.plan).toMatchObject({ strategy: 'undeploy' });
    expect(rel.rollbacks.at(-1)).toMatchObject({ releaseId: relId, deploymentId: r.json.deploymentId, reason: 'error rate up', actor: 'user:carl' });
    // what the Go RollbackWorkflow does
    const run = await call(rs, 'StartRollback', { tenantId: A, releaseId: relId, deploymentId: r.json.deploymentId, trigger: 'manual', reason: 'error rate up', requestedBy: 'user:carl' });
    expect(run).toMatchObject({ plan: { strategy: 'undeploy' }, driver: 'local-process', environmentId: production });
    expect((await call(rs, 'StartRollback', { tenantId: A, releaseId: relId, deploymentId: r.json.deploymentId, trigger: 'manual' })).rollbackId).toBe(run.rollbackId); // idempotent
    ok(await call(rs, 'FinishRollback', { tenantId: A, rollbackId: run.rollbackId, succeeded: true }));
    const d = await trpc(A, 'vic', ['viewer']).deployments.releases.get({ id: relId });
    expect(d.status).toBe('rolled_back');
    expect(d.rollbacks[0]).toMatchObject({ trigger: 'manual', status: 'succeeded', environmentName: 'production' });
    expect(d.runningOn.map((e) => e.name)).toEqual(['staging']);
    expect((await inject('POST', `/v1/releases/${relId}:rollback`, 'tokC', { environmentId: production, reason: 'again' })).status).toBe(400);
  });

  it('failed deploy → automatic rollback to the previous release; failed verification → rollback; rejection', async () => {
    const r2 = await trpc(A, 'mia', ['member']).deployments.releases.create({ projectId: prj, version: '1.1.0', title: 'Next', workItemIds: [wiT1], artifacts: [{ name: 'web', digest: DIGEST('b') }] });
    const sub = await trpc(A, 'mia', ['member']).deployments.releases.submit({ id: r2.releaseId, environmentId: staging });
    const dep = sub.currentDeploymentId!;
    const plan = await call(rs, 'PrepareRelease', { tenantId: A, releaseId: r2.releaseId, deploymentId: dep });
    expect(plan).toMatchObject({ requiredApprovals: 0, rollbackPlan: { strategy: 'redeploy_previous', toReleaseId: relId, toVersion: '1.0.0' } });
    expect(await call(rs, 'RequestReleaseApproval', { tenantId: A, releaseId: r2.releaseId, deploymentId: dep })).toMatchObject({ autoApproved: true });
    for (const to of ['approved', 'deploying']) ok(await call(rs, 'TransitionRelease', { tenantId: A, releaseId: r2.releaseId, deploymentId: dep, to }));
    ok(await call(rs, 'TransitionRelease', { tenantId: A, releaseId: r2.releaseId, deploymentId: dep, to: 'failed', reason: 'deploy command exited 1' }));
    const run = await call(rs, 'StartRollback', { tenantId: A, releaseId: r2.releaseId, deploymentId: dep, trigger: 'automatic', reason: 'deploy failed' });
    expect(run.plan).toMatchObject({ strategy: 'redeploy_previous', toVersion: '1.0.0' });
    ok(await call(rs, 'FinishRollback', { tenantId: A, rollbackId: run.rollbackId, succeeded: true }));
    // SE0 triage: not on `failed` (a rollback plan exists), once after the rollback → stored as an Inbox escalation (+ event)
    const mine = () => triage.calls.filter((c) => c.req.deploymentId === dep || c.req.deploymentId === dep2);
    let dep2 = '';
    expect(mine().map((c) => c.req.trigger)).toEqual(['rollback_completed']);
    expect(mine()[0]!.req).toMatchObject({ releaseId: r2.releaseId, environment: 'staging', rollback: { available: true, status: 'succeeded', toVersion: '1.0.0' } });
    const esc = (await inbox.list(A, { kind: 'escalation' })).find((i) => (i.payload as { diagnosis?: Record<string, unknown> }).diagnosis?.deploymentId === dep);
    expect(esc).toMatchObject({ requestedBy: 'system:deployments', payload: { source: 'failure', origin: 'platform', diagnosis: { kind: 'deployment_triage', trigger: 'rollback_completed', sideEffects: 'none' } } });
    expect(esc?.workItemId).toBeUndefined();
    expect((await events.query(A)).some((e) => e.eventType === 'deployment.triage_reported' && (e.payload as Record<string, unknown>).deploymentId === dep)).toBe(true);
    const d2 = await trpc(A, 'vic', ['viewer']).deployments.releases.get({ id: r2.releaseId });
    expect(d2).toMatchObject({ status: 'rolled_back' });
    expect(d2.deployments.map((x) => `${x.kind}:${x.status}`)).toEqual(expect.arrayContaining(['deploy:rolled_back', 'rollback:succeeded']));
    const board = await trpc(A, 'vic', ['viewer']).deployments.board({ projectId: prj });
    expect(board.environments.find((e) => e.environment.name === 'staging')?.current).toMatchObject({ releaseId: relId, version: '1.0.0' });

    // resubmit → verification fails (canary) → failed → automatic rollback that itself fails → env down
    const again = await trpc(A, 'mia', ['member']).deployments.releases.submit({ id: r2.releaseId, environmentId: staging });
    dep2 = again.currentDeploymentId!;
    await call(rs, 'PrepareRelease', { tenantId: A, releaseId: r2.releaseId, deploymentId: dep2 });
    for (const to of ['approved', 'deploying', 'verifying']) ok(await call(rs, 'TransitionRelease', { tenantId: A, releaseId: r2.releaseId, deploymentId: dep2, to }));
    expect((await call(rs, 'RecordProductionEvidence', { tenantId: A, deploymentId: dep2, kind: 'canary', passed: false, examined: 4, total: 6, summary: 'success ratio 0.66 < 0.95' })).method).toBe('preprod_canary');
    ok(await call(rs, 'TransitionRelease', { tenantId: A, releaseId: r2.releaseId, deploymentId: dep2, to: 'failed', reason: 'verification failed: canary' }));
    const run2 = await call(rs, 'StartRollback', { tenantId: A, releaseId: r2.releaseId, deploymentId: dep2, trigger: 'automatic', reason: 'verification failed' });
    ok(await call(rs, 'FinishRollback', { tenantId: A, rollbackId: run2.rollbackId, succeeded: false, error: 'health check timed out' }));
    expect(mine().map((c) => c.req.trigger)).toEqual(['rollback_completed', 'rollback_failed']);
    expect(mine()[1]!.req).toMatchObject({ verify: [{ kind: 'canary', passed: false }], rollback: { status: 'failed' } });
    const d3 = await trpc(A, 'vic', ['viewer']).deployments.releases.get({ id: r2.releaseId });
    expect(d3.status).toBe('failed');
    expect((await trpc(A, 'vic', ['viewer']).deployments.environments.get({ id: staging })).healthStatus).toBe('down');

    // rejection: one approver rejects → final; the release workflow gets approval_decided(approved=false)
    const r3 = await trpc(A, 'mia', ['member']).deployments.releases.create({ projectId: prj, version: '1.2.0', title: 'Third', workItemIds: [wiT3] });
    const s3 = await trpc(A, 'mia', ['member']).deployments.releases.submit({ id: r3.releaseId, environmentId: staging });
    const dep3 = s3.currentDeploymentId!;
    expect((await call(rs, 'PrepareRelease', { tenantId: A, releaseId: r3.releaseId, deploymentId: dep3 })).requiredApprovals).toBe(2); // T3 ⇒ 2 even on staging
    const ap3 = await call(rs, 'RequestReleaseApproval', { tenantId: A, releaseId: r3.releaseId, deploymentId: dep3 });
    const rej = await trpc(A, 'carl', ['approver']).deployments.releases.decide({ id: r3.releaseId, decision: 'reject', rationale: 'missing runbook' });
    expect(rej).toMatchObject({ status: 'decided', awaitingSecondApprover: false });
    expect(rel.signals.at(-1)).toMatchObject({ name: 'approval_decided', payload: { approved: false, decision: 'rejected', inbox_item_id: ap3.inboxItemId } });
    expect(await call(rs, 'GetReleaseApproval', { tenantId: A, approvalId: ap3.approvalId })).toMatchObject({ decision: 'rejected', approvers: [] });
    ok(await call(rs, 'TransitionRelease', { tenantId: A, releaseId: r3.releaseId, deploymentId: dep3, to: 'rejected', reason: 'missing runbook' }));
    expect((await trpc(A, 'vic', ['viewer']).deployments.releases.get({ id: r3.releaseId })).status).toBe('rejected');
    // cancel of a run awaiting approval goes through the workflow; a rejected release can be cancelled directly
    expect((await trpc(A, 'mia', ['member']).deployments.releases.cancel({ id: r3.releaseId })).status).toBe('cancelled');
  });

  it('cloud targets + cost guardrails: docker/kubernetes/aws-ecs schemas; a cost increase above the project threshold needs a human', async () => {
    const schemas = await inject('GET', '/v1/deploy/target-schemas', 'tokV');
    expect(schemas.json.map((s: { driver: string }) => s.driver)).toEqual(expect.arrayContaining(['docker', 'kubernetes', 'aws-ecs']));
    const inline = await inject('POST', '/v1/environments', 'tokA', { projectId: prj, name: 'k8s', kind: 'custom', driver: 'kubernetes', targetConfig: { namespace: 'shop', deployment: 'api', container: 'api', image: 'ghcr.io/acme/api', kubeconfigSecretRef: 'KUBE', kubeconfig: 'apiVersion: v1' } });
    expect(inline.status).toBe(400);
    expect(inline.json.detail).toContain('config.kubeconfig: is not allowed');
    // project cost policy (default: threshold 0)
    expect(await trpc(A, 'vic', ['viewer']).deployments.costPolicy.get({ projectId: prj })).toMatchObject({ autoApproveMonthlyDelta: 0, currency: 'USD', isDefault: true });
    expect((await inject('PUT', '/v1/deploy/cost-policy', 'tokM', { projectId: prj, autoApproveMonthlyDelta: 100 })).status).toBe(403);
    const pol = await inject('PUT', '/v1/deploy/cost-policy', 'tokA', { projectId: prj, autoApproveMonthlyDelta: 100, expectedRevision: 0 });
    expect(pol.json).toMatchObject({ autoApproveMonthlyDelta: 100, currency: 'USD', revision: 1, isDefault: false });
    expect((await inject('PUT', '/v1/deploy/cost-policy', 'tokA', { projectId: prj, autoApproveMonthlyDelta: 5, expectedRevision: 0 })).status).toBe(409);
    expect((await inject('GET', `/v1/deploy/cost-policy?projectId=${prj}`, 'tokV')).json.autoApproveMonthlyDelta).toBe(100);
    // an environment with a cost estimate (development + T1 would need no approval at all)
    expect((await inject('POST', '/v1/environments', 'tokA', { projectId: prj, name: 'sandbox', kind: 'development', position: 0, driver: 'docker', targetConfig: { image: 'ghcr.io/acme/web', containerName: 'web' }, cost: { currency: 'usd' } })).status).toBe(400);
    const sb = await trpc(A, 'ann', ['admin']).deployments.environments.create({ projectId: prj, name: 'sandbox', kind: 'development', position: 0, driver: 'docker',
      targetConfig: { image: 'ghcr.io/acme/web', containerName: 'web', dryRun: true }, cost: { estimatedMonthlyCost: 300, currency: 'USD', maxReplicas: 2, instanceSize: 's' } });
    expect(sb.cost).toEqual({ estimatedMonthlyCost: 300, currency: 'USD', maxReplicas: 2, instanceSize: 's' });
    const r = await trpc(A, 'mia', ['member']).deployments.releases.create({ projectId: prj, version: '9.0.0', title: 'Cost check', workItemIds: [wiT1], artifacts: [{ name: 'web', digest: DIGEST('c') }] });
    const sub = await trpc(A, 'mia', ['member']).deployments.releases.submit({ id: r.releaseId, environmentId: sb.environmentId });
    const dep = sub.currentDeploymentId!;
    const plan = await call(rs, 'PrepareRelease', { tenantId: A, releaseId: r.releaseId, deploymentId: dep });
    expect(plan).toMatchObject({ ready: true, requiredApprovals: 1, driver: 'docker' });
    const ap = await call(rs, 'RequestReleaseApproval', { tenantId: A, releaseId: r.releaseId, deploymentId: dep });
    expect(ap).toMatchObject({ requiredApprovals: 1, autoApproved: false });
    const detail = await trpc(A, 'vic', ['viewer']).deployments.releases.get({ id: r.releaseId });
    const a = detail.approvals.find((x) => x.deploymentId === dep)!;
    expect(a.cost).toMatchObject({ requiresApproval: true, delta: 300, threshold: 100 });
    expect(a.cost!.reasons[0]).toBe("estimated monthly cost +300 USD (nothing deployed → 300 USD) exceeds the project's auto-approve threshold of 100 USD");
    const item = await inbox.getApproval(A, ap.approvalId);
    expect(item?.package.impact.summary).toContain('Cost approval required: estimated monthly cost +300 USD');
    expect((item?.package.details as { costGuardrail?: { reasons: string[] } }).costGuardrail?.reasons).toHaveLength(1);
    const submitted = (await events.query(A)).filter((e) => e.eventType === 'release.submitted' && (e.payload as Record<string, unknown>).releaseId === r.releaseId);
    expect(submitted[0]?.payload).toMatchObject({ costApprovalRequired: true });
  });

  it('cross-tenant: another tenant sees nothing and cannot drive a run (RLS + API)', async () => {
    expect((await inject('GET', `/v1/releases/${relId}`, 'tokB')).status).toBe(404);
    expect((await inject('GET', `/v1/environments?projectId=${prj}`, 'tokB')).json.items).toEqual([]);
    expect((await inject('GET', '/v1/deployments', 'tokB')).json.items).toEqual([]);
    expect((await trpc(B, 'bob', ['admin']).deployments.releases.list({})).items).toEqual([]);
    await expect(call(rs, 'PrepareRelease', { tenantId: B, releaseId: relId, deploymentId: 'dep_x' })).rejects.toMatchObject({ code: grpc.status.NOT_FOUND });
    for (const t of ['environments', 'releases', 'release_items', 'deployments', 'deployment_logs', 'rollbacks', 'cost_policies']) {
      const n = await db.withTenant(B, (tx) => tx.query(`SELECT count(*)::int AS n FROM deploy.${t}`));
      expect((n.rows[0] as { n: number }).n, t).toBe(0);
    }
    await expect(db.withTenant(B, (tx) => tx.query(`INSERT INTO deploy.environments (environment_id, tenant_id, project_id, name, kind, position, driver, created_by) VALUES ('env_forged', $1, 'p', 'x', 'custom', 0, 'noop', 'x')`, [A]))).rejects.toMatchObject({ code: '42501' });
    await expect(db.withTenant(A, (tx) => tx.query('UPDATE deploy.deployment_logs SET line = $1', ['tampered']))).rejects.toMatchObject({ code: '42501' }); // logs are append-only
  });
});
