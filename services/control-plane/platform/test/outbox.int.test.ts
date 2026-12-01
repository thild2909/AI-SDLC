/** Transactional outbox → NATS JetStream (subject msn.<tenant>.<domain>.<event>), at-least-once with ordering per tenant. */
import { AckPolicy, connect, DeliverPolicy, type NatsConnection } from 'nats';
import { afterAll, describe, expect, it } from 'vitest';
import { Db } from '../src/db/db.js';
import { PgEventStore } from '../src/events/event-store.js';
import { InMemoryOutboxSink, NatsJetStreamSink, OutboxPublisher } from '../src/events/outbox.js';
import { DB_URL, dbAvailable } from './app-harness.js';
import { uniqueTenant } from './helpers.js';

const NATS_URL = process.env.MSN_NATS_URL ?? 'nats://localhost:4222';
async function natsUp() { try { const nc = await connect({ servers: NATS_URL, timeout: 2000 }); await nc.close(); return true; } catch { return false; } }
const up = (await dbAvailable()) && (await natsUp());

describe.skipIf(!up)('outbox → NATS JetStream', () => {
  const db = new Db(DB_URL, 'aeip_app', 4);
  const store = new PgEventStore(db);
  let nc: NatsConnection | undefined;
  afterAll(async () => { await nc?.close(); await db.close(); });

  it('events written in a tenant transaction are published once acknowledged, with msgID = event id', async () => {
    const tenant = uniqueTenant('ob');
    const sink = new NatsJetStreamSink(NATS_URL, 'MSN_EVENTS');
    await sink.connect();
    const e1 = (await store.append({ eventType: 'task.state_changed', tenantId: tenant, actor: 'test', taskId: 't1', payload: { from: 'ready', to: 'leased' } })).event;
    const e2 = (await store.append({ eventType: 'approval.decided', tenantId: tenant, actor: 'test', payload: { decision: 'approved' } })).event;
    const report = await new OutboxPublisher(store, sink, { tenantId: tenant }).drain();
    expect(report.published).toBe(2);
    expect((await store.listOutbox(tenant, { unpublishedOnly: true }))).toHaveLength(0);

    nc = await connect({ servers: NATS_URL });
    const jsm = await nc.jetstreamManager();
    const name = `test_${tenant.replace(/[^a-z0-9]/g, '')}`;
    await jsm.consumers.add('MSN_EVENTS', { durable_name: name, filter_subject: `msn.${tenant}.>`, ack_policy: AckPolicy.Explicit, deliver_policy: DeliverPolicy.All });
    const consumer = await nc.jetstream().consumers.get('MSN_EVENTS', name);
    const got: Array<{ subject: string; id: string }> = [];
    const msgs = await consumer.fetch({ max_messages: 2, expires: 3000 });
    for await (const m of msgs) { got.push({ subject: m.subject, id: (m.json() as { eventId: string }).eventId }); m.ack(); }
    expect(got).toEqual([{ subject: `msn.${tenant}.task.state_changed`, id: e1.eventId }, { subject: `msn.${tenant}.approval.decided`, id: e2.eventId }]);
    await jsm.consumers.delete('MSN_EVENTS', name);
    await sink.close();
  });

  it('a failing sink keeps rows unpublished (retried later) and holds back later rows of the same tenant', async () => {
    const tenant = uniqueTenant('ob');
    await store.append({ eventType: 'work_item.created', tenantId: tenant, actor: 'test', payload: {} });
    await store.append({ eventType: 'work_item.state_changed', tenantId: tenant, actor: 'test', payload: {} });
    const sink = new InMemoryOutboxSink();
    sink.failNext = 1;
    const r = await new OutboxPublisher(store, sink, { tenantId: tenant }).publishOnce();
    expect(r).toMatchObject({ published: 0, failed: 1 });
    const pending = await store.listOutbox(tenant, { unpublishedOnly: true });
    expect(pending).toHaveLength(2);
    expect(pending[0]!.lastError).toBe('sink unavailable');
    expect((await new OutboxPublisher(store, sink, { tenantId: tenant }).drain()).published).toBe(2);
    expect(sink.received.map((x) => x.payload.eventType)).toEqual(['work_item.created', 'work_item.state_changed']);
  });
});
