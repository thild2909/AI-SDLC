/** Impact + design → code endpoints against the real Postgres (RLS): facts queries, REST + tRPC, tenant isolation. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import superjson from 'superjson';
import { Db } from '../src/db/db.js';
import { PgImpactFacts } from '../src/impact/store.js';
import { dbAvailable, startHarness, type Harness } from './app-harness.js';

const up = await dbAvailable();

describe.skipIf(!up)('impact e2e', () => {
  let h: Harness;
  let prj = ''; let story = '';
  beforeAll(async () => {
    h = await startHarness();
    prj = `im-${h.tenantA.slice(-8)}`;
    expect((await h.inject('POST', '/v1/projects', { token: 'tokA', body: { name: 'Impact', projectId: prj, defaultRiskFloor: 'T1' } })).status).toBe(201);
    story = (await h.inject('POST', '/v1/work-items', { token: 'tokA', body: { projectId: prj, kind: 'feature', title: 'Pay by card' } })).json.workItemId;
  });
  afterAll(async () => { await h?.close(); });

  it('facts run under RLS and return empty sets for a fresh story', async () => {
    const f = new PgImpactFacts(h.app.get(Db));
    expect(await f.workItems(h.tenantA, [story])).toEqual([{ workItemId: story, projectId: prj, title: 'Pay by card', riskTier: expect.any(String), ownershipPaths: [] }]);
    expect(await f.workItems(h.tenantB, [story])).toEqual([]);
    expect(await f.componentLinks(h.tenantA, prj)).toEqual([]);
    expect(await f.changedFiles(h.tenantA, story)).toEqual([]);
    expect(await f.designs(h.tenantA, story)).toEqual([]);
    expect(await f.mergedChanges(h.tenantA, story)).toEqual([]);
  });

  it('GET /v1/work-items/{id}/impact (heuristic without a knowledge graph) and /design-code; tRPC; isolation', async () => {
    const r = await h.inject('GET', `/v1/work-items/${story}/impact`, { token: 'tokV' });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ workItemId: story, projectId: prj, basis: 'heuristic', graphBlastRadius: null });
    expect(r.json.seeds).toEqual([{ kind: 'work_item', key: `work_item:${story}`, label: 'Pay by card', found: false }]);
    expect((await h.inject('GET', `/v1/work-items/${story}/impact`, { token: 'tokB' })).status).toBe(404);
    const d = await h.inject('GET', `/v1/work-items/${story}/design-code`, { token: 'tokA' });
    expect(d.status).toBe(200);
    expect(d.json).toEqual({ workItemId: story, designs: [], changes: [], links: [], modules: [] });
    const q = encodeURIComponent(JSON.stringify(superjson.serialize({ workItemId: story })));
    expect(superjson.deserialize<{ basis: string }>((await h.inject('GET', `/trpc/traceability.impact?input=${q}`, { token: 'tokA' })).json.result.data).basis).toBe('heuristic');
  });
});
