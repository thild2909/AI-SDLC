/** Traceability (0043) against the real Postgres: event log → projector (facts under RLS) → KG batches; typed requirements REST. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import superjson from 'superjson';
import { Db } from '../src/db/db.js';
import { PgEventStore } from '../src/events/event-store.js';
import { InboxService } from '../src/inbox/inbox.service.js';
import { FakeKnowledgeGraph } from '../src/traceability/knowledge.client.js';
import { PgCursorStore, PgSpecRequirementsStore, PgTraceFacts } from '../src/traceability/store.js';
import { TraceabilityProjector } from '../src/traceability/traceability.service.js';
import { dbAvailable, startHarness, type Harness } from './app-harness.js';

const up = await dbAvailable();

describe.skipIf(!up)('traceability e2e', () => {
  let h: Harness;
  let prj = ''; let epic = ''; let story = '';
  beforeAll(async () => {
    h = await startHarness();
    prj = `tr-${h.tenantA.slice(-8)}`;
    expect((await h.inject('POST', '/v1/projects', { token: 'tokA', body: { name: 'Trace', projectId: prj, defaultRiskFloor: 'T1' } })).status).toBe(201);
    epic = (await h.inject('POST', '/v1/work-items', { token: 'tokA', body: { projectId: prj, kind: 'feature', title: 'Checkout', level: 'epic' } })).json.workItemId;
    story = (await h.inject('POST', '/v1/work-items', { token: 'tokA', body: { projectId: prj, kind: 'feature', title: 'Pay by card', parentWorkItemId: epic } })).json.workItemId;
    await h.app.get(InboxService).requestApproval(h.tenantA, {
      requestedBy: 'system:orchestrator', workItemId: story, projectId: prj,
      package: { action: `spec:${story}`, sideEffectClass: 'SE0', impact: { summary: 'spec' }, details: {
        spec_id: 'spec_tr', spec_version: 1, acceptance: [{ id: 'AC-1', statement: 'card is charged' }],
        requirements: [{ id: 'FR-1', kind: 'functional', text: 'card payment', acceptance_refs: ['AC-1'] }, { id: 'NFR-1', kind: 'non_functional', text: 'p95 < 300 ms' }],
      } },
    });
  });
  afterAll(async () => { await h?.close(); });

  it('projects the tenant event log once and persists the typed requirements of the spec approval', async () => {
    const db = h.app.get(Db);
    const knowledge = new FakeKnowledgeGraph();
    const cursors = new PgCursorStore(db);
    const p = new TraceabilityProjector({ events: h.app.get(PgEventStore), facts: new PgTraceFacts(db), requirements: new PgSpecRequirementsStore(db), cursors, knowledge });
    expect(await cursors.pendingTenants()).toContain(h.tenantA);
    let run = await p.projectTenant(h.tenantA);
    while (run.events > 0 && !run.stopped) run = await p.projectTenant(h.tenantA); // drain (batches of 200)
    expect(run.stopped).toBeUndefined();
    expect(await cursors.pendingTenants()).not.toContain(h.tenantA);
    const edges = knowledge.batches.flatMap((b) => b.batch.edges);
    expect(edges).toContainEqual({ from: { kind: 'project', identity: { ref: prj } }, to: { kind: 'work_item', identity: { ref: epic } }, rel: 'CONTAINS' });
    expect(edges).toContainEqual({ from: { kind: 'work_item', identity: { ref: epic } }, to: { kind: 'work_item', identity: { ref: story } }, rel: 'CONTAINS' });
    expect(edges).toContainEqual({ from: { kind: 'requirement', identity: { specId: 'spec_tr', acId: 'AC-1' } }, to: { kind: 'requirement', identity: { specId: 'spec_tr', acId: 'FR-1' } }, rel: 'SATISFIES' });
    expect(knowledge.batches.every((b) => b.tenantId === h.tenantA)).toBe(true);
    // re-running is a no-op (cursor)
    const n = knowledge.batches.length;
    expect((await p.projectTenant(h.tenantA)).events).toBe(0);
    expect(knowledge.batches.length).toBe(n);
  });

  it('exposes the requirements (REST + tRPC, tenant-isolated) and a degraded chain without a knowledge service', async () => {
    const r = await h.inject('GET', `/v1/work-items/${story}/requirements`, { token: 'tokV' });
    expect(r.status).toBe(200);
    expect(r.json.items.map((x: { requirementId: string; kind: string; status: string }) => `${x.requirementId}:${x.kind}:${x.status}`)).toEqual(['FR-1:functional:proposed', 'NFR-1:non_functional:proposed']);
    expect((await h.inject('GET', `/v1/work-items/${story}/requirements`, { token: 'tokB' })).json.items).toEqual([]);
    const q = encodeURIComponent(JSON.stringify(superjson.serialize({ workItemId: story })));
    expect(superjson.deserialize<{ items: unknown[] }>((await h.inject('GET', `/trpc/traceability.requirements?input=${q}`, { token: 'tokA' })).json.result.data).items).toHaveLength(2);
    const t = await h.inject('GET', `/v1/traceability/${story}`, { token: 'tokA' });
    expect(t.status).toBe(200);
    expect(t.json).toMatchObject({ degraded: 'knowledge_unavailable', root: { kind: 'work_item', ref: story, level: 'story' }, projectId: prj });
    expect(t.json.requirements).toHaveLength(2);
    expect((await h.inject('GET', `/v1/traceability/${prj}`, { token: 'tokA' })).json.root).toMatchObject({ kind: 'project', title: 'Trace' });
    expect((await h.inject('GET', '/v1/traceability/nope', { token: 'tokA' })).status).toBe(404);
    expect((await h.inject('GET', `/v1/traceability/${story}`, { token: 'tokB' })).status).toBe(404);
    expect((await h.inject('POST', '/v1/traceability/sync', { token: 'tokV' })).status).toBe(403);
  });
});
