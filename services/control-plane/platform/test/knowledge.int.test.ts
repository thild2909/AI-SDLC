/** Knowledge Infrastructure (0050) against the real Postgres: tRPC `knowledge.*` under RLS + the stage-gate projector on the event log. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import superjson from 'superjson';
import { Db } from '../src/db/db.js';
import { PgEventStore } from '../src/events/event-store.js';
import { BLOB_STORE } from '../src/tokens.js';
import type { BlobStore } from '../src/evidence/blob.js';
import { FakeKnowledgeAi } from '../src/knowledge/ai.client.js';
import { KnowledgeService } from '../src/knowledge/knowledge.service.js';
import { MemoryStageGateCursor, PgCursorSource, PgStageGateFacts, STAGE_GATE_ACTOR, StageGateProjector } from '../src/knowledge/stage-gate.js';
import { PgKnowledgeStore } from '../src/knowledge/store.js';
import { dbAvailable, spec, startHarness, type Harness } from './app-harness.js';

const up = await dbAvailable();

describe.skipIf(!up)('knowledge e2e', () => {
  let h: Harness;
  let prj = '';
  const trpc = async (kind: 'query' | 'mutation', path: string, token: string, input?: unknown) => {
    const res = kind === 'query'
      ? await h.inject('GET', `/trpc/${path}${input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(superjson.serialize(input)))}`}`, { token })
      : await h.app.getHttpAdapter().getInstance().inject({ method: 'POST', url: `/trpc/${path}`, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: JSON.stringify(superjson.serialize(input)) })
        .then((r) => ({ status: r.statusCode, json: JSON.parse(r.body) }));
    return { status: res.status, data: res.json?.result ? superjson.deserialize<any>(res.json.result.data) : undefined, error: res.json?.error };
  };

  beforeAll(async () => {
    h = await startHarness();
    prj = `kn-${h.tenantA.slice(-8)}`;
    expect((await h.inject('POST', '/v1/projects', { token: 'tokA', body: { name: 'Knowledge', projectId: prj, defaultRiskFloor: 'T1' } })).status).toBe(201);
  });
  afterAll(async () => {
    if (!h) return;
    const tenants = [h.tenantA, h.tenantB];
    await h.app.get(Db).system(async (tx) => {
      await tx.query('DELETE FROM knowledge.item_versions WHERE tenant_id = ANY($1)', [tenants]);
      await tx.query('DELETE FROM knowledge.items WHERE tenant_id = ANY($1)', [tenants]);
      await tx.query('DELETE FROM knowledge.relations WHERE tenant_id = ANY($1)', [tenants]);
      await tx.query('DELETE FROM knowledge.sources WHERE tenant_id = ANY($1)', [tenants]);
      await tx.query('DELETE FROM knowledge.role_domain_access WHERE tenant_id = ANY($1)', [tenants]);
    });
    await h.close();
  });

  it('items: create → version → human approval; RBAC and tenant isolation', async () => {
    expect((await trpc('query', 'knowledge.domains', 'tokV')).data).toHaveLength(12);
    const input = { kb: 'project', projectId: prj, itemType: 'business_rule', itemKey: 'BR-1', title: 'Refunds within 30 days', content: { rule: 'refund <= 30 days' } };
    expect((await trpc('mutation', 'knowledge.items.create', 'tokV', input)).status).toBe(403);
    const created = await trpc('mutation', 'knowledge.items.create', 'tokA', input);
    expect(created.data).toMatchObject({ status: 'draft', sdlcDomain: 'business', currentVersion: 1, createdBy: 'user:ann' });
    const id = created.data.itemId as string;
    expect((await trpc('mutation', 'knowledge.items.create', 'tokA', input)).status).toBe(409);
    const v2 = await trpc('mutation', 'knowledge.items.addVersion', 'tokA', { id, version: { content: { rule: 'refund <= 14 days' }, changeNote: 'policy change', expectedVersion: 1 } });
    expect(v2.data.item).toMatchObject({ status: 'proposed', currentVersion: 2 });
    expect((await trpc('mutation', 'knowledge.items.addVersion', 'tokA', { id, version: { content: {}, expectedVersion: 1 } })).status).toBe(409);
    expect((await trpc('mutation', 'knowledge.items.approve', 'tokV', { id })).status).toBe(403);
    expect((await trpc('mutation', 'knowledge.items.approve', 'tokC', { id })).data).toMatchObject({ status: 'approved', approvedVersion: 2, approvedBy: 'user:carl' });
    const got = await trpc('query', 'knowledge.items.get', 'tokV', { id });
    expect(got.data.versions.map((v: { version: number; body: string }) => v.version)).toEqual([2, 1]);
    expect(got.data.versions[0].body).toContain('refund <= 14 days');
    expect((await trpc('query', 'knowledge.items.get', 'tokB', { id })).status).toBe(404);
    expect((await trpc('query', 'knowledge.items.list', 'tokB', {})).data.items).toEqual([]);
    // versions are immutable for the application role
    await expect(h.app.get(Db).withTenant(h.tenantA, (tx) => tx.query(`UPDATE knowledge.item_versions SET body = 'x' WHERE item_id = $1`, [id]))).rejects.toThrow(/permission denied/);
    // catalog: one view over the knowledge bases with counts
    const cat = await trpc('query', 'knowledge.catalog', 'tokV', { projectId: prj });
    expect(cat.data.entries.map((e: { ref: string }) => e.ref)).toContain(`ki:${id}`);
    expect(cat.data.totals.byKb.project).toBeGreaterThanOrEqual(1);
    expect(cat.data.totals.byDomain.business).toBeGreaterThanOrEqual(1);
  });

  it('relations (recursive CTE) and the access matrix (tenant override, admin only)', async () => {
    for (const [f, t] of [['wi:e', 'wi:f'], ['wi:f', 'wi:s'], ['wi:s', 'wi:e']]) {
      expect((await trpc('mutation', 'knowledge.relations.add', 'tokA', { fromRef: f, toRef: t, relation: 'decomposed_into' })).status).toBe(200);
    }
    const tr = await trpc('query', 'knowledge.relations.traverse', 'tokV', { ref: 'wi:e', direction: 'out', maxDepth: 5 });
    expect(tr.data.edges.map((e: { fromRef: string; toRef: string; depth: number }) => `${e.fromRef}>${e.toRef}@${e.depth}`)).toEqual(['wi:e>wi:f@1', 'wi:f>wi:s@2']);
    const both = await trpc('query', 'knowledge.relations.traverse', 'tokV', { ref: 'wi:f', direction: 'both', maxDepth: 1 });
    expect(both.data.edges).toHaveLength(2);
    expect((await trpc('query', 'knowledge.relations.traverse', 'tokB', { ref: 'wi:e', direction: 'out' })).data.edges).toEqual([]);

    const def = await trpc('query', 'knowledge.accessMatrix.get', 'tokV', { role: 'qa' });
    expect(def.data.rows.find((r: { domainId: string }) => r.domainId === 'testing')).toMatchObject({ access: 'write', source: 'default' });
    expect((await trpc('mutation', 'knowledge.accessMatrix.set', 'tokC', { role: 'qa', entries: [] })).status).toBe(403);
    const set = await trpc('mutation', 'knowledge.accessMatrix.set', 'tokA', { role: 'qa', entries: [{ domainId: 'testing', access: 'read' }] });
    expect(set.data.rows).toEqual([expect.objectContaining({ domainId: 'testing', access: 'read', source: 'tenant' })]);
    // the platform default is untouched for the other tenant
    expect((await trpc('query', 'knowledge.accessMatrix.get', 'tokB', { role: 'qa' })).data.rows.length).toBe(def.data.rows.length);
  });

  it('document upload: bytes in the blob store; no AI service configured → source failed with the reason', async () => {
    const r = await trpc('mutation', 'knowledge.sources.upload', 'tokA', { title: 'Glossary', kb: 'project', sdlcDomain: 'business', projectId: prj, contentType: 'text/markdown', contentBase64: Buffer.from('# Terms').toString('base64') });
    expect(r.data.ingested).toBe(false);
    expect(r.data.source).toMatchObject({ status: 'failed', bytes: 7 });
    expect(r.data.source.error).toMatch(/not configured/);
    expect(await h.app.get<BlobStore>(BLOB_STORE).has(h.tenantA, r.data.source.blobSha256)).toBe(true);
    // with an AI service answering, the same flow ends indexed (PgKnowledgeStore + fake AI)
    const svc = new KnowledgeService({ store: new PgKnowledgeStore(h.app.get(Db)), blobs: h.app.get<BlobStore>(BLOB_STORE), ai: new FakeKnowledgeAi(), maxUploadBytes: 1 << 20 });
    const ok = await svc.uploadSource({ tenantId: h.tenantA, principal: { id: 'ann', kind: 'human', roles: ['admin'] }, roles: ['admin'] },
      { title: 'Runbook', kb: 'project', sdlcDomain: 'operational', projectId: prj, contentType: 'text/plain', contentBase64: Buffer.from('restart').toString('base64'), accessRoles: [] });
    expect(ok.source).toMatchObject({ status: 'indexed', chunkCount: 1, extractor: 'fake' });
    expect(ok.source.indexedAt).not.toBeNull();
    const list = await trpc('query', 'knowledge.sources.list', 'tokV', { projectId: prj });
    expect(list.data.items.map((s: { status: string }) => s.status).sort()).toEqual(['failed', 'indexed']);
  });

  it('stage gate: an approved spec becomes a proposed PRD version (once), with the decomposition chain', async () => {
    const epic = (await h.inject('POST', '/v1/work-items', { token: 'tokA', body: { projectId: prj, kind: 'feature', title: 'Checkout', level: 'epic' } })).json.workItemId as string;
    const story = (await h.inject('POST', '/v1/work-items', { token: 'tokA', body: { projectId: prj, kind: 'feature', title: 'Pay by card', parentWorkItemId: epic } })).json.workItemId as string;
    const sp = await h.inject('POST', `/v1/work-items/${story}/spec`, { token: 'tokA', body: spec(['AC-1', 'AC-2']) });
    expect((await h.inject('POST', `/v1/specs/${sp.json.specId}/versions/1:approve`, { token: 'tokA' })).status).toBeLessThan(300);

    const db = h.app.get(Db);
    const store = new PgKnowledgeStore(db);
    const source = new PgCursorSource(db);
    expect(await source.seed(h.tenantA)).toBe(0);
    const p = new StageGateProjector({ events: h.app.get(PgEventStore), facts: new PgStageGateFacts(db), store, cursor: new MemoryStageGateCursor() });
    let run = await p.projectTenant(h.tenantA);
    while (run.events > 0 && !run.stopped) run = await p.projectTenant(h.tenantA);
    expect(run.stopped).toBeUndefined();
    const items = await store.listItems(h.tenantA, { itemType: 'prd', limit: 10 });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kb: 'project', projectId: prj, sdlcDomain: 'requirement', itemKey: `PRD/${story}`, status: 'proposed', createdBy: STAGE_GATE_ACTOR, sourceRef: `spec:${sp.json.specId}@v1` });
    const versions = await store.versions(h.tenantA, items[0]!.itemId);
    expect(versions).toHaveLength(1);
    expect(versions[0]!.content).toMatchObject({ workItemId: story, specVersion: 1, acceptanceCriteria: [{ acId: 'AC-1' }, { acId: 'AC-2' }] });
    expect(versions[0]!.sourceEvent).toBeTruthy();
    const rels = await store.listRelations(h.tenantA, { ref: `wi:${epic}`, direction: 'out', limit: 10 });
    expect(rels).toEqual([expect.objectContaining({ toRef: `wi:${story}`, relation: 'decomposed_into', createdBy: STAGE_GATE_ACTOR })]);
    // durable-enough cursor: a restarted projector seeds from the last projected event and adds nothing
    expect(await source.seed(h.tenantA)).toBeGreaterThan(0);
    const restarted = new StageGateProjector({ events: h.app.get(PgEventStore), facts: new PgStageGateFacts(db), store, cursor: new MemoryStageGateCursor(source) });
    let r2 = await restarted.projectTenant(h.tenantA);
    while (r2.events > 0 && !r2.stopped) r2 = await restarted.projectTenant(h.tenantA);
    expect(await store.versions(h.tenantA, items[0]!.itemId)).toHaveLength(1);
    // replay from 0: idempotent by source event
    const replay = new StageGateProjector({ events: h.app.get(PgEventStore), facts: new PgStageGateFacts(db), store, cursor: new MemoryStageGateCursor() });
    let r3 = await replay.projectTenant(h.tenantA);
    while (r3.events > 0 && !r3.stopped) r3 = await replay.projectTenant(h.tenantA);
    expect(r3.versions).toBe(0);
    expect(await store.versions(h.tenantA, items[0]!.itemId)).toHaveLength(1);
    // the stage-gate sync procedure is lead/admin only and disabled under MSN_ENV=test by default
    expect((await trpc('mutation', 'knowledge.syncStageGate', 'tokV')).status).toBe(403);
    expect((await trpc('mutation', 'knowledge.syncStageGate', 'tokA')).data.stopped).toMatch(/disabled/);
  });
});
