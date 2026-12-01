/** workItems.create idempotency keys (REST + tRPC) and the admin outbox dead-letter API, against the real Postgres. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import superjson from 'superjson';
import { Db } from '../src/db/db.js';
import { PgEventStore } from '../src/events/event-store.js';
import { InMemoryOutboxSink, OutboxPublisher } from '../src/events/outbox.js';
import { DB_URL, dbAvailable, startHarness, type Harness } from './app-harness.js';

const up = await dbAvailable();

describe.skipIf(!up)('idempotent work item create + outbox DLQ admin API', () => {
  let h: Harness;
  let prj = '';
  const db = new Db(DB_URL, 'aeip_app', 2);
  beforeAll(async () => {
    h = await startHarness();
    prj = `idem-${h.tenantA.slice(-8)}`;
    expect((await h.inject('POST', '/v1/projects', { token: 'tokA', body: { name: 'Idem', projectId: prj } })).status).toBe(201);
  });
  afterAll(async () => { await h?.close(); await db.close(); });

  it('REST: a retried create with the same idempotencyKey returns the same work item; a different body is a 409', async () => {
    const body = { projectId: prj, kind: 'feature', title: 'Assistant-created item', idempotencyKey: 'assist-req-1' };
    const a = await h.inject('POST', '/v1/work-items', { token: 'tokA', body });
    expect(a.status).toBe(201);
    expect(a.json).toMatchObject({ replayed: false, orchestration: { status: 'submitted' } });
    const submitted = h.orchestrator.submitted.length;
    const b = await h.inject('POST', '/v1/work-items', { token: 'tokA', body });
    expect(b.status).toBe(201);
    expect(b.json).toMatchObject({ workItemId: a.json.workItemId, replayed: true });
    expect(h.orchestrator.submitted.length).toBe(submitted); // no second submission
    const c = await h.inject('POST', '/v1/work-items', { token: 'tokA', body: { ...body, title: 'something else' } });
    expect(c.status).toBe(409);
    expect(c.json).toMatchObject({ code: 'CONFLICT' });
    // the Idempotency-Key header works too
    const hb = { projectId: prj, kind: 'bug', title: 'Header keyed' };
    const d1 = await h.inject('POST', '/v1/work-items', { token: 'tokA', body: hb, headers: { 'idempotency-key': 'hdr-1' } });
    const d2 = await h.inject('POST', '/v1/work-items', { token: 'tokA', body: hb, headers: { 'idempotency-key': 'hdr-1' } });
    expect(d2.json.workItemId).toBe(d1.json.workItemId);
    // concurrent retries converge on one work item
    const cb = { projectId: prj, kind: 'chore', title: 'Concurrent', idempotencyKey: 'race-1' };
    const rs = await Promise.all([1, 2, 3].map(() => h.inject('POST', '/v1/work-items', { token: 'tokA', body: cb })));
    expect(rs.every((r) => r.status === 201)).toBe(true);
    expect(new Set(rs.map((r) => r.json.workItemId)).size).toBe(1);
    const list = await h.inject('GET', `/v1/work-items?projectId=${prj}&limit=100`, { token: 'tokA' });
    expect(list.json.items.filter((x: { title: string }) => x.title === 'Concurrent')).toHaveLength(1);
  });

  it('tRPC workItems.create accepts idempotencyKey; keys are tenant-scoped', async () => {
    const input = { projectId: prj, kind: 'feature', title: 'Via tRPC', idempotencyKey: 'trpc-1' };
    const a = await h.inject('POST', '/trpc/workItems.create', { token: 'tokA', body: superjson.serialize(input) });
    const b = await h.inject('POST', '/trpc/workItems.create', { token: 'tokA', body: superjson.serialize(input) });
    const ja = superjson.deserialize<{ workItemId: string; replayed: boolean }>(a.json.result.data);
    const jb = superjson.deserialize<{ workItemId: string; replayed: boolean }>(b.json.result.data);
    expect(jb).toMatchObject({ workItemId: ja.workItemId, replayed: true });
    // same key in another tenant is independent (that tenant has no such project ⇒ 404, i.e. no cross-tenant replay)
    const other = await h.inject('POST', '/trpc/workItems.create', { token: 'tokB', body: superjson.serialize(input) });
    expect(other.status).toBe(404);
  });

  it('admin lists and requeues dead letters (REST + tRPC); non-admins are forbidden', async () => {
    const store = new PgEventStore(db);
    await store.append({ eventType: 'poison.event', tenantId: h.tenantA, actor: 'test', payload: {} });
    const sink = new InMemoryOutboxSink();
    const orig = sink.publish.bind(sink);
    sink.publish = async (r) => { if (r.payload.eventType === 'poison.event') throw new Error('rejected'); return orig(r); }; // only the poison row fails
    await new OutboxPublisher(store, sink, { tenantId: h.tenantA, maxAttempts: 1 }).drain();
    const list = await h.inject('GET', '/v1/admin/outbox/dead-letters', { token: 'tokA' });
    expect(list.status).toBe(200);
    const row = list.json.items.find((x: { eventType: string }) => x.eventType === 'poison.event');
    expect(row).toBeDefined();
    expect((await h.inject('GET', '/v1/admin/outbox/dead-letters', { token: 'tokC' })).status).toBe(403);
    expect((await h.inject('GET', '/v1/admin/outbox/dead-letters', { token: 'tokB' })).json.items).toHaveLength(0);
    const rq = await h.inject('POST', `/v1/admin/outbox/dead-letters/${row.dlqId}:requeue`, { token: 'tokA' });
    expect(rq.status).toBe(201);
    expect(rq.json).toMatchObject({ dlqId: row.dlqId, requeuedBy: expect.stringContaining('ann') });
    expect((await h.inject('POST', `/v1/admin/outbox/dead-letters/${row.dlqId}:requeue`, { token: 'tokA' })).status).toBe(409);
    const t = await h.inject('GET', `/trpc/outbox.deadLetters?input=${encodeURIComponent(JSON.stringify(superjson.serialize({ status: 'all' })))}`, { token: 'tokA' });
    const items = superjson.deserialize<{ items: Array<{ dlqId: number; requeuedAt?: string }> }>(t.json.result.data).items;
    expect(items.find((x) => x.dlqId === row.dlqId)?.requeuedAt).toBeDefined();
  });
});
