/**
 * Code & Reviews through the real transports: harness `workspace_diff` evidence over gRPC → auto change set + review
 * run (in-process hook) → tRPC (RBAC, approval rules, tenant isolation) and REST (agents with the service token).
 */
import 'reflect-metadata';
import * as grpc from '@grpc/grpc-js';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import superjson from 'superjson';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule, configureApp, createAdapter } from '../src/app.module.js';
import { FakeGuardClient } from '../src/clients/guard.client.js';
import { FakeOrchestratorClient } from '../src/clients/orchestrator.client.js';
import { testConfig } from '../src/config/config.js';
import { InMemoryOutboxSink } from '../src/events/outbox.js';
import { EvidenceService } from '../src/evidence/evidence.service.js';
import { jsonToStruct } from '../src/grpc/codec.js';
import { loadProtos, serviceCtor } from '../src/grpc/proto.js';
import { GrpcHost } from '../src/modules.js';
import { FakeCodeReviewAgent, type PullRequestSource } from '../src/reviews/clients.js';
import { REVIEW_AGENT, REVIEW_PRS } from '../src/reviews/reviews.module.js';
import { GUARD_CLIENT, ORCHESTRATOR_CLIENT, OUTBOX_SINK, PLATFORM_CONFIG } from '../src/tokens.js';
import { SpecService } from '../src/work/specs.service.js';
import { WorkflowService } from '../src/work/workflows.service.js';
import { WorkItemService } from '../src/work/work-items.service.js';
import { DB_URL, dbAvailable } from './app-harness.js';
import { descriptor, specBody, uniqueTenant } from './helpers.js';

const up = await dbAvailable();
const DIFF = 'diff --git a/src/api/users.ts b/src/api/users.ts\n--- a/src/api/users.ts\n+++ b/src/api/users.ts\n@@ -1,2 +1,3 @@\n export function getUser(id: string) {\n+  console.log(id);\n   return db.find(id);\n';

describe.skipIf(!up)('reviews API (tRPC + REST + gRPC hook)', () => {
  let app: NestFastifyApplication; let grpcClient: grpc.Client;
  const A = uniqueTenant('rapa'); const B = uniqueTenant('rapb');
  const agent = new FakeCodeReviewAgent();
  agent.report = () => ({
    findings: [{ source: 'analyzer', ruleId: 'debug.leftover', severity: 'low', category: 'style', file: 'src/api/users.ts', line: 2, title: 'Debug output', rationale: 'remove', suggestedPatch: '--- a/src/api/users.ts\n+++ b/src/api/users.ts\n@@ -2,1 +2,0 @@\n-  console.log(id);\n' }],
    checks: ['secret_scan', 'sca', 'sast', 'docs_links', 'api_docs_sync'].map((method) => ({ method, result: 'passed', examined: 1, total: 1, summary: 'ok', findings: [], ruleSetVersion: 't', limitations: [] })),
    llmStatus: 'skipped', llmModel: '', llmError: '', analyzers: ['rules'], guardUsed: true,
  });
  const prs: PullRequestSource = { invoke: async () => ({ ok: false, items: [], errorCode: 'PERMISSION_DENIED', errorMessage: 'GitHub App not installed on acme/secret' }) };
  let taskId = '';

  const inject = async (method: string, url: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const res = await app.getHttpAdapter().getInstance().inject({
      method: method as 'GET', url, headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(opts.headers ?? {}) },
      ...(opts.body !== undefined ? { payload: JSON.stringify(opts.body) } : {}),
    });
    let json: any; try { json = JSON.parse(res.body); } catch { json = undefined; } // eslint-disable-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, json };
  };
  const q = async (token: string, path: string, input: unknown) => {
    const r = await inject('GET', `/trpc/${path}?input=${encodeURIComponent(JSON.stringify(superjson.serialize(input)))}`, { token });
    return { status: r.status, data: r.status === 200 ? superjson.deserialize<any>(r.json.result.data) : r.json }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const m = async (token: string, path: string, input: unknown) => {
    const r = await inject('POST', `/trpc/${path}`, { token, body: superjson.serialize(input) });
    return { status: r.status, data: r.status === 200 ? superjson.deserialize<any>(r.json.result.data) : r.json }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };

  beforeAll(async () => {
    const cfg = testConfig({
      MSN_DATABASE_URL: DB_URL, MSN_PLATFORM_GRPC_PORT: '0', MSN_PLATFORM_GRPC_HOST: '127.0.0.1', MSN_BLOB_FS_ROOT: mkdtempSync(join(tmpdir(), 'msn-rapi-')), MSN_SERVICE_TOKEN: 'svc-secret',
      MSN_AUTH_DEV_TOKENS: [`tokA=${A}:ann:admin|approver`, `tokC=${A}:carl:approver`, `tokM=${A}:mia:member`, `tokV=${A}:vic:viewer`, `tokB=${B}:bob:admin|approver`].join(','),
    });
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PLATFORM_CONFIG).useValue(cfg).overrideProvider(GUARD_CLIENT).useValue(new FakeGuardClient())
      .overrideProvider(ORCHESTRATOR_CLIENT).useValue(new FakeOrchestratorClient()).overrideProvider(OUTBOX_SINK).useValue(new InMemoryOutboxSink())
      .overrideProvider(REVIEW_AGENT).useValue(agent).overrideProvider(REVIEW_PRS).useValue(prs)
      .compile();
    app = mod.createNestApplication<NestFastifyApplication>(createAdapter(), { logger: false });
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    grpcClient = new (serviceCtor(loadProtos(cfg.MSN_PROTO_DIR), 'msn.platform.v1.EvidenceService'))(`127.0.0.1:${app.get(GrpcHost).server.boundPort}`, grpc.credentials.createInsecure());
    // a T2 task (work item → approved spec → sealed plan)
    const workItems = app.get(WorkItemService); const specs = app.get(SpecService); const workflows = app.get(WorkflowService);
    const wi = await workItems.create(A, { projectId: 'shop', kind: 'feature', title: 'Users API', createdBy: 'user:ann', riskTier: 'T2', riskOverrideBy: 'ann' }, { kind: 'human', id: 'ann' });
    const v = await specs.createSpec(A, { workItemId: wi.workItemId, lifecycleMode: 'spec_anchored', body: specBody(['AC-1']), createdBy: { kind: 'human', id: 'ann' } });
    await specs.submitForReview(A, v.specId, 1, { kind: 'human', id: 'ann' });
    await specs.approve(A, v.specId, 1, { kind: 'human', id: 'bob' });
    taskId = (await workflows.upsertPlan(A, descriptor(A, wi.workItemId, v.specId), { kind: 'orchestrator', id: 'o' })).tasks.find((t) => t.nodeId === 'impl')!.taskId;
  });
  afterAll(async () => { grpcClient?.close(); await app?.close(); });

  let csId = '';
  it('harness workspace_diff over gRPC → CAS artifact → change set + review evidence (hook)', async () => {
    const rec = await new Promise<{ evidenceId: string }>((res, rej) => (grpcClient as any).Record({ // eslint-disable-line @typescript-eslint/no-explicit-any
      scope: { tenantId: A, projectId: 'shop', principal: 'system:harness' },
      evidence: jsonToStruct({ kind: 'workspace_diff', produced_by: 'harness', task_id: taskId, work_item_id: 'x', contract_hash: 'c', session_id: 'hs_1', agent_run_id: 'ar_1', at: '2026-12-01T00:00:00Z',
        data: { base_commit: 'base123', unified_diff: DIFF, changed_files: ['src/api/users.ts'], truncated: false } }),
    }, new grpc.Metadata(), { deadline: Date.now() + 10_000 }, (e: unknown, r: { evidenceId: string }) => (e ? rej(e) : res(r))));
    const ev = await app.get(EvidenceService).get(A, rec.evidenceId);
    expect(ev).toMatchObject({ method: 'workspace_diff', subject: { kind: 'task', id: taskId }, artifacts: [{ role: 'supporting', contentType: 'text/x-diff' }] });
    let items: any[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
    for (let i = 0; i < 40 && !items.length; i++) { await new Promise((r) => setTimeout(r, 150)); items = (await q('tokA', 'reviews.list', { taskId })).data.items; }
    expect(items).toHaveLength(1);
    csId = items[0].changeSetId;
    expect(items[0]).toMatchObject({ source: 'harness', riskTier: 'T2', author: 'agent:developer', stats: { files: 1, additions: 1, deletions: 0 } });
    // the hook ran the review: G4/GD evidence bound to the task; required-check ids resolve from it
    let checks: any[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
    for (let i = 0; i < 40 && checks.length < 5; i++) { await new Promise((r) => setTimeout(r, 150)); checks = (await q('tokA', 'reviews.security', { id: csId })).data.checks; }
    expect(checks.map((c) => c.result)).toEqual(['passed', 'passed', 'passed', 'passed', 'passed']);
    expect((await app.get(EvidenceService).checkStatuses(A, taskId, ['sast', 'secret_scan'])).map((s) => s.status)).toEqual(['passed', 'passed']);
    const gates = await m('tokM', 'reviews.evaluateGates', { changeSetId: csId });
    expect(gates.data.gates.map((g: { gate: string; status: string }) => [g.gate, g.status])).toEqual([['G4', 'passed'], ['GD', 'passed']]);
  });

  it('tRPC detail: parsed lines, permissions per caller; RBAC: viewers read only', async () => {
    const d = await q('tokM', 'reviews.get', { id: csId });
    expect(d.status).toBe(200);
    expect(d.data.files[0].hunks[0].lines.map((l: { kind: string; newLine: number | null }) => [l.kind, l.newLine])).toEqual([['context', 1], ['add', 2], ['context', 3]]);
    expect(d.data.permissions).toMatchObject({ canApprove: false, approveBlockedReason: expect.stringMatching(/approver/), canComment: true });
    expect((await q('tokC', 'reviews.get', { id: csId })).data.permissions.canApprove).toBe(true);
    expect((await q('tokV', 'reviews.get', { id: csId })).data.permissions).toMatchObject({ canComment: false, canApprove: false });
    expect((await m('tokV', 'reviews.openThread', { changeSetId: csId, filePath: 'src/api/users.ts', line: 2, side: 'new', body: 'x' })).status).toBe(403);
    expect((await m('tokM', 'reviews.decide', { changeSetId: csId, decision: 'approve' })).status).toBe(403);
    const t = await m('tokM', 'reviews.openThread', { changeSetId: csId, filePath: 'src/api/users.ts', line: 2, side: 'new', body: 'please drop the log' });
    expect(t.status).toBe(200);
  });

  it('REST with the service token acts as an agent: may comment / request changes, never approve', async () => {
    const svc = { token: 'svc-secret', headers: { 'x-msn-tenant': A } };
    const th = await inject('POST', `/v1/reviews/change-sets/${csId}/threads`, { ...svc, body: { agent: 'reviewer', filePath: 'src/api/users.ts', line: 2, side: 'new', body: 'Debug output leaks ids' } });
    expect(th.status).toBe(201);
    expect(th.json.comments[0]).toMatchObject({ author: 'agent:reviewer', authorKind: 'agent' });
    const ap = await inject('POST', `/v1/reviews/change-sets/${csId}:decide`, { ...svc, body: { agent: 'reviewer', decision: 'approve' } });
    expect(ap.status).toBe(403);
    expect(ap.json).toMatchObject({ code: 'PERMISSION_DENIED', reason: 'AGENT_CANNOT_APPROVE' });
    const f = (await q('tokA', 'reviews.get', { id: csId })).data.findings[0];
    const apply = await inject('POST', `/v1/reviews/findings/${f.findingId}:apply`, { ...svc, body: { agent: 'reviewer', mode: 'autonomous' } });
    expect(apply.json).toMatchObject({ confirmed: false }); // T2: autonomy never self-confirms
    expect((await inject('POST', `/v1/reviews/change-sets/${csId}/proposals/${apply.json.proposalRevision}:confirm`, svc)).status).toBe(403); // route needs a user
    const ok = await m('tokM', 'reviews.confirmProposal', { changeSetId: csId, revision: apply.json.proposalRevision });
    expect(ok.data).toMatchObject({ currentRevision: apply.json.proposalRevision });
  });

  it('approval through tRPC: an approver approves (T2); the change set becomes approved', async () => {
    const r = await m('tokC', 'reviews.decide', { changeSetId: csId, decision: 'approve', body: 'ok' });
    expect(r.data).toMatchObject({ status: 'approved', approval: { approvers: ['human:carl'] } });
    expect((await q('tokA', 'reviews.list', { needsMyReview: true })).data.items.map((i: { changeSetId: string }) => i.changeSetId)).not.toContain(csId);
  });

  it('upstream errors are reported, not hidden: a refused GitHub PR is PERMISSION_DENIED (no fallback)', async () => {
    const r = await m('tokA', 'reviews.ingestPullRequest', { repo: 'acme/secret', number: 1, projectId: 'shop' });
    expect(r.status).toBe(403);
  });

  it('tenant isolation over tRPC and REST', async () => {
    expect((await q('tokB', 'reviews.get', { id: csId })).status).toBe(404);
    expect((await q('tokB', 'reviews.list', {})).data.items).toEqual([]);
    expect((await inject('GET', `/v1/reviews/change-sets/${csId}`, { token: 'tokB' })).status).toBe(404);
    expect((await q('tokA', 'reviews.get', { id: csId })).status).toBe(200);
  });
});
