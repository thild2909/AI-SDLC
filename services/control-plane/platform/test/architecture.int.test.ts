/**
 * Architecture & Diagrams over the real app (Fastify inject, real Postgres + RLS) and a fake Architect Agent served over
 * REAL gRPC (msn.ai.v1.ArchitectureService from api/proto): documents + immutable versions, server-side diff, T2+ Inbox
 * approvals, ADR lifecycle (accept via Inbox by a different approver, supersede, deprecate), component links, generate /
 * draft through the AI client, RBAC, tenant isolation (API + database), events on the hash chain.
 */
import 'reflect-metadata';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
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
import { jsonToStruct } from '../src/grpc/codec.js';
import { LOADER_OPTIONS } from '../src/grpc/proto.js';
import { GUARD_CLIENT, MEMORY_SOURCES, ORCHESTRATOR_CLIENT, OUTBOX_SINK, PLATFORM_CONFIG } from '../src/tokens.js';
import { FakeMemorySourceClient, SourceChangeNotifier } from '../src/clients/memory-sources.client.js';
import { DB_URL, dbAvailable } from './app-harness.js';
import { uniqueTenant } from './helpers.js';

const up = await dbAvailable() && await (async () => {
  const db = new Db(DB_URL, 'aeip_app', 1);
  try { return (await db.pool.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0017_architecture.sql'`)).rowCount === 1; } catch { return false; } finally { await db.close(); }
})();

const containerModel = (extra = false) => ({
  nodes: [
    { id: 'ctr:console', label: 'console', type: 'container', technology: 'Next.js' },
    { id: 'ctr:platform', label: 'platform', type: 'container', technology: 'NestJS' },
    ...(extra ? [{ id: 'ctr:ai', label: 'ai', type: 'container', technology: 'Python' }] : []),
  ],
  edges: [
    { id: 'ctr:console->ctr:platform', from: 'ctr:console', to: 'ctr:platform', label: 'tRPC/HTTP' },
    ...(extra ? [{ id: 'ctr:platform->ctr:ai', from: 'ctr:platform', to: 'ctr:ai', label: 'gRPC: ArchitectureService' }] : []),
  ],
});

/** Fake Architect Agent on a real gRPC server. */
function startFakeAi(protoDir: string): Promise<{ server: grpc.Server; port: number; calls: Array<{ method: string; req: Record<string, unknown> }> }> {
  const def = protoLoader.loadSync(['msn/common/v1/common.proto', 'msn/ai/v1/architecture.proto'], { ...LOADER_OPTIONS, includeDirs: [protoDir] });
  const pkg = grpc.loadPackageDefinition(def) as unknown as { msn: { ai: { v1: { ArchitectureService: grpc.ServiceClientConstructor } } } };
  const calls: Array<{ method: string; req: Record<string, unknown> }> = [];
  const server = new grpc.Server();
  server.addService(pkg.msn.ai.v1.ArchitectureService.service, {
    GenerateFromRepo: (call: grpc.ServerUnaryCall<Record<string, unknown>, unknown>, cb: grpc.sendUnaryData<unknown>) => {
      calls.push({ method: 'GenerateFromRepo', req: call.request });
      if (call.request.repo === 'nope') { cb({ code: grpc.status.INVALID_ARGUMENT, details: 'unknown repo nope' }); return; }
      cb(null, {
        diagrams: [
          { key: 'erd', kind: 'erd', title: 'ERD', mermaid: 'erDiagram', sources: ['db/postgres/migrations/0000_foundation.sql'], model: jsonToStruct({
            nodes: [{ id: 'table:core.tenants', label: 'core.tenants', type: 'table', attributes: { schema: 'core', columns: [{ name: 'tenant_id', type: 'text', pk: true, nullable: false }] }, tags: [] },
              { id: 'table:core.projects', label: 'core.projects', type: 'table', attributes: { schema: 'core', columns: [{ name: 'project_id', type: 'text', pk: true, nullable: false }, { name: 'tenant_id', type: 'text', nullable: false }] }, tags: [] }],
            edges: [{ id: 'fk:core.projects(tenant_id)->core.tenants', from: 'table:core.projects', to: 'table:core.tenants', type: 'fk', label: 'tenant_id', attributes: { columns: ['tenant_id'], refColumns: ['tenant_id'] } }],
            attributes: {},
          }) },
          { key: 'containers', kind: 'c4_container', title: 'Containers', mermaid: 'flowchart LR', sources: [], model: jsonToStruct(containerModel(true)) },
        ],
        links: [{ componentKey: 'ctr:platform', repo: 'msn-aisdlc', paths: ['services/control-plane/platform'], owners: ['@platform-team'], source: 'extractor' },
          { componentKey: 'table:core.projects', repo: 'msn-aisdlc', paths: ['db/postgres/migrations/0000_foundation.sql'], owners: [], source: 'kg' }],
        summary: 'generated', warnings: ['kg index missing for repo'], generator: 'repo-extractors@1', sourceDigest: 'a'.repeat(64),
      });
    },
    DraftFromSpec: (call: grpc.ServerUnaryCall<Record<string, unknown>, unknown>, cb: grpc.sendUnaryData<unknown>) => {
      calls.push({ method: 'DraftFromSpec', req: call.request });
      cb(null, {
        diagrams: [{ key: 'seq-reset', kind: 'sequence', title: 'Password reset', mermaid: '', sources: [], model: jsonToStruct({
          nodes: [{ id: 'user', label: 'User', type: 'person' }, { id: 'api', label: 'API"] ; click api call x()', type: 'participant' }],
          edges: [{ id: 'm1', from: 'user', to: 'api', label: 'POST /reset', order: 1, type: 'sync' }, { id: 'm2', from: 'api', to: 'user', label: '202', order: 2, type: 'reply' }],
        }) }],
        adrs: [{ title: 'Use signed tokens for reset links', context: 'Reset links must expire', options: [{ title: 'Signed JWT', pros: ['stateless'], cons: ['revocation'] }, { title: 'DB token', pros: ['revocable'], cons: ['state'] }], decision: 'DB token', consequences: 'One table more' }],
        summary: 'drafted', warnings: [], generator: 'architect-llm@1', sourceDigest: 'b'.repeat(64),
      });
    },
  });
  return new Promise((res, rej) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, port) => (e ? rej(e) : res({ server, port, calls }))));
}

describe.skipIf(!up)('architecture module (REST + tRPC + Postgres + gRPC Architect Agent)', () => {
  const A = uniqueTenant('arA'); const B = uniqueTenant('arB');
  const P = `p-${A.slice(-8)}`; const PB = `p-${B.slice(-8)}`;
  let app: NestFastifyApplication; let ai: Awaited<ReturnType<typeof startFakeAi>>; let db: Db;

  const inject = async (method: string, url: string, token: string, body?: unknown) => {
    const r = await app.getHttpAdapter().getInstance().inject({ method: method as 'GET', url, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { payload: JSON.stringify(body) } : {}) });
    let json: any; try { json = JSON.parse(r.body); } catch { json = undefined; }
    return { status: r.statusCode, json };
  };
  const trpcQuery = async (path: string, input: unknown, token: string) => {
    const r = await app.getHttpAdapter().getInstance().inject({ method: 'GET', url: `/trpc/${path}?input=${encodeURIComponent(JSON.stringify({ json: input }))}`, headers: { authorization: `Bearer ${token}` } });
    return { status: r.statusCode, json: JSON.parse(r.body) };
  };
  const trpcMutation = async (path: string, input: unknown, token: string) => {
    const r = await app.getHttpAdapter().getInstance().inject({ method: 'POST', url: `/trpc/${path}`, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: JSON.stringify({ json: input }) });
    return { status: r.statusCode, json: JSON.parse(r.body) };
  };
  const approvalItem = async (action: string) => {
    const r = await inject('GET', '/v1/inbox?kind=approval&status=open', 'tokP');
    return (r.json.items as Array<{ inboxItemId: string; package: { action: string; packageHash: string; summary: string; affectedComponents: string[] } }>).find((i) => i.package.action === action);
  };

  const memoryCalls = new FakeMemorySourceClient();
  const memory = new SourceChangeNotifier(memoryCalls);
  const sourceRefs = async () => { await memory.settled(); return memoryCalls.calls.map((c) => `${c.kind}:${c.ref}`); };

  beforeAll(async () => {
    const base = testConfig();
    ai = await startFakeAi(base.MSN_PROTO_DIR);
    const cfg = testConfig({
      MSN_DATABASE_URL: DB_URL, MSN_PLATFORM_GRPC_PORT: '0', MSN_PLATFORM_GRPC_HOST: '127.0.0.1', MSN_BLOB_FS_ROOT: mkdtempSync(join(tmpdir(), 'msn-arch-')),
      MSN_ARCH_AI_ADDR: `127.0.0.1:${ai.port}`, MSN_ARCH_AI_DEADLINE_MS: '5000',
      MSN_AUTH_DEV_TOKENS: [`tokA=${A}:ann:admin`, `tokM=${A}:mia:member`, `tokL=${A}:leo:lead`, `tokP=${A}:pat:approver`, `tokV=${A}:vic:viewer`, `tokB=${B}:bob:admin`].join(','),
    });
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PLATFORM_CONFIG).useValue(cfg).overrideProvider(GUARD_CLIENT).useValue(new FakeGuardClient())
      .overrideProvider(ORCHESTRATOR_CLIENT).useValue(new FakeOrchestratorClient()).overrideProvider(OUTBOX_SINK).useValue(new InMemoryOutboxSink())
      .overrideProvider(MEMORY_SOURCES).useValue(memory)
      .compile();
    app = mod.createNestApplication<NestFastifyApplication>(createAdapter(), { logger: false });
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    db = new Db(DB_URL, 'aeip_app', 2);
    expect((await inject('POST', '/v1/projects', 'tokA', { name: 'Arch A', projectId: P })).status).toBe(201);
    expect((await inject('POST', '/v1/projects', 'tokB', { name: 'Arch B', projectId: PB })).status).toBe(201);
  });
  afterAll(async () => { await app?.close(); ai?.server.forceShutdown(); await db?.close(); });

  let docId = '';
  it('creates a T1 document with an immutable, content-hashed v1 (member); viewers read but cannot write', async () => {
    const forbidden = await inject('POST', '/v1/architecture/documents', 'tokV', { projectId: P, title: 'x' });
    expect(forbidden.status).toBe(403);
    const r = await inject('POST', '/v1/architecture/documents', 'tokM', { projectId: P, title: 'System', riskTier: 'T1', initial: { summary: 'v1', diagrams: [{ key: 'containers', kind: 'c4_container', title: 'Containers', model: containerModel() }] } });
    expect(r.status).toBe(201);
    docId = r.json.document.documentId;
    expect(r.json.document).toMatchObject({ projectId: P, currentVersion: 1, latestVersion: 1, riskTier: 'T1', approvalRequired: false, diagramCount: 1 });
    expect(r.json.version).toMatchObject({ version: 1, status: 'current', source: 'manual', createdBy: 'user:mia' });
    expect(r.json.version.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(r.json.diagrams[0].mermaid.split('\n')[0]).toBe('flowchart LR');
    const list = await inject('GET', `/v1/architecture/documents?projectId=${P}`, 'tokV');
    expect(list.status).toBe(200);
    expect(list.json.items.map((d: { documentId: string }) => d.documentId)).toEqual([docId]);
    const invalid = await inject('POST', `/v1/architecture/documents/${docId}/versions`, 'tokM', { baseVersion: 1, diagrams: [{ key: 'c', kind: 'c4_container', title: 'C', model: { nodes: [], edges: [{ id: 'e', from: 'x', to: 'y' }] } }] });
    expect(invalid.status).toBe(400);
    expect(invalid.json.detail ?? invalid.json.title).toBeDefined();
  });

  it('saves v2 (optimistic concurrency, no-op refused), diffs server-side, keeps v1 immutable', async () => {
    const stale = await inject('POST', `/v1/architecture/documents/${docId}/versions`, 'tokM', { baseVersion: 0, diagrams: [] });
    expect(stale.status).toBe(409);
    const same = await inject('POST', `/v1/architecture/documents/${docId}/versions`, 'tokM', { baseVersion: 1, summary: 'v1', diagrams: [{ key: 'containers', kind: 'c4_container', title: 'Containers', model: containerModel() }] });
    expect(same.status).toBe(400);
    const v2 = await inject('POST', `/v1/architecture/documents/${docId}/versions`, 'tokM', { baseVersion: 1, summary: 'v2', message: 'add ai', diagrams: [{ key: 'containers', kind: 'c4_container', title: 'Containers', model: containerModel(true) }] });
    expect(v2.status).toBe(201);
    expect(v2.json.saved).toMatchObject({ version: 2, status: 'current', approvalId: null });
    const doc = await inject('GET', `/v1/architecture/documents/${docId}`, 'tokV');
    expect(doc.json.versions.map((v: { version: number; status: string }) => [v.version, v.status])).toEqual([[2, 'current'], [1, 'superseded']]);
    const diff = await inject('GET', `/v1/architecture/documents/${docId}/diff?from=1&to=2`, 'tokV');
    expect(diff.status).toBe(200);
    expect(diff.json.totals).toEqual({ diagrams: { added: 0, removed: 0, changed: 1 }, nodes: { added: 1, removed: 0, changed: 0 }, edges: { added: 1, removed: 0, changed: 0 } });
    expect(diff.json.diagrams[0].diff.nodes.added[0].id).toBe('ctr:ai');
    const v1 = await inject('GET', `/v1/architecture/documents/${docId}/versions/1`, 'tokV');
    expect(v1.json.diagrams[0].model.nodes).toHaveLength(2);
    // tRPC: same service, superjson envelope
    const t = await trpcQuery('architecture.documents.diff', { id: docId, from: 2, to: 1 }, 'tokV');
    expect(t.status).toBe(200);
    expect(t.json.result.data.json.totals.nodes).toEqual({ added: 0, removed: 1, changed: 0 });
    const tw = await trpcMutation('architecture.documents.saveVersion', { id: docId, version: { baseVersion: 2, diagrams: [] } }, 'tokV');
    expect(tw.status).toBe(403);
  });

  it('a T2+ architecture change waits for an Inbox approval by someone else; rejection keeps the current version', async () => {
    const r = await inject('POST', '/v1/architecture/documents', 'tokM', { projectId: P, title: 'Payments', riskTier: 'T2', initial: { diagrams: [{ key: 'containers', kind: 'c4_container', title: 'Containers', model: containerModel() }] } });
    expect(r.status).toBe(201);
    const id = r.json.document.documentId;
    expect(r.json.document).toMatchObject({ currentVersion: 0, latestVersion: 1, pendingVersion: 1, approvalRequired: true });
    expect(r.json.version).toMatchObject({ version: 1, status: 'pending_approval' });
    const busy = await inject('POST', `/v1/architecture/documents/${id}/versions`, 'tokM', { baseVersion: 1, diagrams: [] });
    expect(busy.status).toBe(409);
    const item = await approvalItem(`architecture:version:${id}@1`);
    expect(item).toBeDefined();
    expect(item!.package.summary).toContain('Payments');
    expect(item!.package.affectedComponents).toEqual(['ctr:console', 'ctr:platform']);
    expect((await inject('POST', `/v1/inbox/${item!.inboxItemId}:decide`, 'tokM', { decision: 'approve', rationale: 'mine' })).status).toBe(403); // requester / not an approver
    expect((await inject('POST', `/v1/inbox/${item!.inboxItemId}:decide`, 'tokP', { decision: 'approve', rationale: 'ok' })).status).toBe(201);
    const after = await inject('GET', `/v1/architecture/documents/${id}`, 'tokV');
    expect(after.json.document).toMatchObject({ currentVersion: 1, pendingVersion: null });
    expect(after.json.version).toMatchObject({ status: 'current', decidedBy: 'user:pat' });
    expect(await sourceRefs()).toEqual(expect.arrayContaining([`spec:${id}`, `spec:${id}@1`])); // memory revalidation trigger
    const v2 = await inject('POST', `/v1/architecture/documents/${id}/versions`, 'tokM', { baseVersion: 1, diagrams: [{ key: 'containers', kind: 'c4_container', title: 'Containers', model: containerModel(true) }] });
    expect(v2.json.saved.status).toBe('pending_approval');
    const item2 = await approvalItem(`architecture:version:${id}@2`);
    expect((await inject('POST', `/v1/inbox/${item2!.inboxItemId}:decide`, 'tokP', { decision: 'reject', rationale: 'not now' })).status).toBe(201);
    const final = await inject('GET', `/v1/architecture/documents/${id}`, 'tokV');
    expect(final.json.document.currentVersion).toBe(1);
    expect((await sourceRefs()).filter((r) => r === `spec:${id}@2`)).toHaveLength(0); // rejected ⇒ no trigger
    expect(final.json.versions.map((v: { version: number; status: string }) => [v.version, v.status])).toEqual([[2, 'rejected'], [1, 'current']]);
    // lowering the tier of a T2+ document is a lead decision
    expect((await inject('PATCH', `/v1/architecture/documents/${id}`, 'tokM', { riskTier: 'T1' })).status).toBe(403);
    expect((await inject('PATCH', `/v1/architecture/documents/${id}`, 'tokL', { riskTier: 'T1' })).json.riskTier).toBe('T1');
  });

  let adr1 = ''; let adr2 = ''; let wi = '';
  it('ADR lifecycle: member proposes; lead requests acceptance; a different approver accepts; supersede; deprecate', async () => {
    const c = await inject('POST', '/v1/architecture/adrs', 'tokM', { projectId: P, title: 'Use Postgres RLS for tenancy', context: 'multi-tenant', options: [{ title: 'RLS', pros: ['db enforced'] }, { title: 'schema per tenant', cons: ['ops'] }], decision: 'RLS', consequences: 'app role NOBYPASSRLS' });
    expect(c.status).toBe(201);
    adr1 = c.json.adrId;
    expect(c.json).toMatchObject({ number: 1, status: 'proposed', revision: 1, source: 'manual' });
    expect((await inject('POST', `/v1/architecture/adrs/${adr1}:request-acceptance`, 'tokM', {})).status).toBe(403);
    const req = await inject('POST', `/v1/architecture/adrs/${adr1}:request-acceptance`, 'tokL', {});
    expect(req.status).toBe(201);
    expect(req.json.adr.pendingApprovalId).toBe(req.json.approvalId);
    expect((await inject('PUT', `/v1/architecture/adrs/${adr1}`, 'tokM', { revision: 1, decision: 'changed under review' })).status).toBe(409);
    const item = await approvalItem(`adr:accept:${adr1}`);
    const self = await inject('POST', `/v1/inbox/${item!.inboxItemId}:decide`, 'tokL', { decision: 'approve', rationale: 'self' });
    expect(self.status).toBe(403);
    expect((await inject('POST', `/v1/inbox/${item!.inboxItemId}:decide`, 'tokP', { decision: 'approve', rationale: 'agreed' })).status).toBe(201);
    const acc = await inject('GET', `/v1/architecture/adrs/${adr1}`, 'tokV');
    expect(acc.json).toMatchObject({ status: 'accepted', decidedBy: 'user:pat', pendingApprovalId: null });
    expect(acc.json.lastDecision).toMatchObject({ decision: 'approved', by: 'user:pat', rationale: 'agreed' });
    expect((await inject('PUT', `/v1/architecture/adrs/${adr1}`, 'tokM', { revision: 1, decision: 'x' })).status).toBe(400); // accepted ADRs are immutable

    const w = await inject('POST', '/v1/work-items', 'tokM', { projectId: P, kind: 'feature', title: 'Password reset', description: 'Users reset their password by email', riskTier: 'T1' });
    expect(w.status).toBe(201);
    wi = w.json.workItemId;
    const c2 = await inject('POST', '/v1/architecture/adrs', 'tokM', { projectId: P, title: 'RLS + per-tenant keys', decision: 'RLS and KMS keys', supersedesAdrId: adr1, workItemIds: [wi] });
    expect(c2.status).toBe(201);
    adr2 = c2.json.adrId;
    expect(c2.json).toMatchObject({ number: 2, supersedesAdrId: adr1, workItemIds: [wi] });
    const upd = await inject('PUT', `/v1/architecture/adrs/${adr2}`, 'tokM', { revision: 1, consequences: 'key rotation runbook' });
    expect(upd.json.revision).toBe(2);
    await inject('POST', `/v1/architecture/adrs/${adr2}:request-acceptance`, 'tokL', { reason: 'reviewed' });
    const item2 = await approvalItem(`adr:accept:${adr2}`);
    expect((await inject('POST', `/v1/inbox/${item2!.inboxItemId}:decide`, 'tokP', { decision: 'approve', rationale: 'ok' })).status).toBe(201);
    const list = await inject('GET', `/v1/architecture/adrs?projectId=${P}`, 'tokV');
    const st = Object.fromEntries(list.json.items.map((a: { adrId: string; status: string }) => [a.adrId, a.status]));
    expect(st).toEqual({ [adr1]: 'superseded', [adr2]: 'accepted' });
    expect((await inject('GET', `/v1/architecture/adrs/${adr1}`, 'tokV')).json.supersededByAdrId).toBe(adr2);
    const adrCalls = (await sourceRefs()).filter((r) => r.startsWith('adr:'));
    expect(adrCalls).toEqual([`adr:${adr1}`, 'adr:ADR-1', `adr:${adr2}`, 'adr:ADR-2', `adr:${adr1}`]);
    expect(memoryCalls.calls.filter((c) => c.kind === 'adr').every((c) => c.projectId === P)).toBe(true);
    const byWi = await trpcQuery('architecture.forWorkItem', { workItemId: wi }, 'tokV');
    expect(byWi.json.result.data.json.adrs.map((a: { adrId: string }) => a.adrId)).toEqual([adr2]);
    expect((await inject('POST', `/v1/architecture/adrs/${adr2}:deprecate`, 'tokM', {})).status).toBe(403);
    const dep = await inject('POST', `/v1/architecture/adrs/${adr2}:deprecate`, 'tokP', { reason: 'replaced by platform KMS' });
    expect(dep.json.adr.status).toBe('deprecated');
    expect((await inject('POST', `/v1/architecture/adrs/${adr2}:request-acceptance`, 'tokL', {})).status).toBe(400);
  });

  it('generates from the repository through the Architect Agent (real gRPC) and stores component → code links', async () => {
    const bad = await inject('POST', '/v1/architecture/generate', 'tokM', { projectId: P, repo: 'nope' });
    expect(bad.status).toBe(400);
    const r = await inject('POST', '/v1/architecture/generate', 'tokM', { projectId: P, repo: 'msn-aisdlc', kinds: ['erd', 'c4_container'] });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ generator: 'repo-extractors@1', warnings: ['kg index missing for repo'], links: 2, unchanged: false });
    expect(r.json.version).toMatchObject({ version: 1, source: 'repo', status: 'current' });
    const call = ai.calls.find((c) => c.method === 'GenerateFromRepo' && c.req.repo === 'msn-aisdlc')!;
    expect(call.req).toMatchObject({ kinds: ['erd', 'c4_container'], useKnowledgeGraph: true, scope: expect.objectContaining({ tenantId: A, projectId: P, principal: 'user:mia' }) });
    const id = r.json.document.documentId;
    const doc = await inject('GET', `/v1/architecture/documents/${id}`, 'tokV');
    expect(doc.json.diagrams.map((d: { key: string }) => d.key)).toEqual(['erd', 'containers']);
    expect(doc.json.diagrams[0].mermaid).toContain('erDiagram'); // re-rendered by the platform, never trusted from the agent
    const again = await inject('POST', '/v1/architecture/generate', 'tokM', { projectId: P, repo: 'msn-aisdlc', documentId: id });
    expect(again.json.unchanged).toBe(true);
    const links = await inject('GET', `/v1/architecture/links?projectId=${P}&componentKey=ctr:platform`, 'tokV');
    expect(links.json.items).toEqual([expect.objectContaining({ repo: 'msn-aisdlc', paths: ['services/control-plane/platform'], owners: ['@platform-team'], source: 'extractor' })]);
    const manual = await inject('PUT', '/v1/architecture/links', 'tokM', { projectId: P, componentKey: 'ctr:platform', repo: 'msn-aisdlc', paths: ['services/control-plane/platform/src'], owners: ['@ann'] });
    expect(manual.json).toMatchObject({ source: 'manual', owners: ['@ann'] });
    expect((await inject('PUT', '/v1/architecture/links', 'tokM', { projectId: P, componentKey: 'x', repo: 'r', paths: ['../etc/passwd'] })).status).toBe(400);
  });

  it('drafts design + ADRs from a work item (LLM output = data: re-validated, escaped, ADRs only proposed)', async () => {
    const r = await trpcMutation('architecture.draftFromWorkItem', { workItemId: wi, kinds: ['sequence'], includeAdrs: true }, 'tokM');
    expect(r.status).toBe(200);
    const out = r.json.result.data.json;
    expect(out.version).toMatchObject({ source: 'agent', workItemId: wi });
    expect(out.adrs).toEqual([expect.objectContaining({ status: 'proposed', source: 'agent', workItemIds: [wi], number: 3 })]);
    const call = ai.calls.find((c) => c.method === 'DraftFromSpec')!;
    expect(call.req.specText).toContain('Users reset their password by email');
    expect(call.req.workItemId).toBe(wi);
    const doc = await inject('GET', `/v1/architecture/documents/${out.document.documentId}`, 'tokV');
    const mer: string = doc.json.diagrams[0].mermaid;
    expect(mer.split('\n')[0]).toBe('sequenceDiagram');
    expect(mer).not.toMatch(/^\s*click /m);
    const byWi = await inject('GET', `/v1/architecture/work-items/${wi}`, 'tokV');
    expect(byWi.json.versions).toEqual([expect.objectContaining({ documentId: out.document.documentId, version: 1 })]);
    expect(byWi.json.adrs.map((a: { number: number }) => a.number)).toEqual([2, 3]);
  });

  it('another tenant sees nothing and cannot act (API)', async () => {
    expect((await inject('GET', `/v1/architecture/documents/${docId}`, 'tokB')).status).toBe(404);
    expect((await inject('GET', `/v1/architecture/documents?projectId=${P}`, 'tokB')).status).toBe(404);
    expect((await inject('GET', `/v1/architecture/documents/${docId}/diff?from=1&to=2`, 'tokB')).status).toBe(404);
    expect((await inject('POST', `/v1/architecture/documents/${docId}/versions`, 'tokB', { baseVersion: 2, diagrams: [] })).status).toBe(404);
    expect((await inject('GET', `/v1/architecture/adrs/${adr1}`, 'tokB')).status).toBe(404);
    expect((await inject('POST', `/v1/architecture/adrs/${adr1}:deprecate`, 'tokB', {})).status).toBe(404);
    expect((await inject('POST', '/v1/architecture/adrs', 'tokB', { projectId: PB, title: 'x', supersedesAdrId: adr1 })).status).toBe(404);
    expect((await inject('GET', `/v1/architecture/links?projectId=${P}`, 'tokB')).status).toBe(404);
    expect((await inject('GET', `/v1/architecture/documents?projectId=${PB}`, 'tokB')).json.items).toEqual([]);
  });

  it('the database enforces isolation and immutability (RLS WITH CHECK, grants)', async () => {
    await expect(db.withTenant(B, (tx) => tx.query(`INSERT INTO arch.documents (document_id, tenant_id, project_id, title, created_by) VALUES ('doc_forged', $1, $2, 'x', 'x')`, [A, P]))).rejects.toMatchObject({ code: '42501' });
    expect((await db.withTenant(B, (tx) => tx.query('SELECT * FROM arch.diagrams'))).rows).toEqual([]);
    expect((await db.withTenant(B, (tx) => tx.query('SELECT * FROM arch.adrs'))).rows).toEqual([]);
    await expect(db.withTenant(A, (tx) => tx.query(`UPDATE arch.document_versions SET content_hash = $1 WHERE document_id = $2`, ['0'.repeat(64), docId]))).rejects.toMatchObject({ code: '42501' });
    await expect(db.withTenant(A, (tx) => tx.query(`UPDATE arch.diagrams SET model = '{}'::jsonb WHERE document_id = $1`, [docId]))).rejects.toMatchObject({ code: '42501' });
    await expect(db.withTenant(A, (tx) => tx.query(`DELETE FROM arch.document_versions WHERE document_id = $1`, [docId]))).rejects.toMatchObject({ code: '42501' });
    // FORCE RLS: a non-superuser table owner sees no rows without a tenant (superusers bypass RLS by design)
    const su = (await db.pool.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user')).rows[0].rolsuper;
    if (!su) expect((await db.pool.query('SELECT count(*)::int AS n FROM arch.documents')).rows[0].n).toBe(0);
  });

  it('every state change is on the tenant hash chain', async () => {
    const events = app.get(PgEventStore);
    const types = new Set((await events.query(A)).map((e) => e.eventType));
    for (const t of ['architecture.document_created', 'architecture.version_saved', 'architecture.version_current', 'architecture.version_approval_requested', 'architecture.version_rejected',
      'architecture.adr_created', 'architecture.adr_updated', 'architecture.adr_acceptance_requested', 'architecture.adr_accepted', 'architecture.adr_superseded', 'architecture.adr_deprecated',
      'architecture.component_linked', 'architecture.document_updated']) expect(types, t).toContain(t);
    expect((await events.verifyChain(A)).ok).toBe(true);
    expect((await events.query(B)).some((e) => e.eventType.startsWith('architecture.'))).toBe(false);
  });
});
