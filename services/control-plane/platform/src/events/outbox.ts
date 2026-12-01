/**
 * Outbox relay (docs/08 §4): drains events.outbox to a sink (NATS JetStream). At-least-once: a row is marked
 * published only after the sink acknowledged it; consumers dedupe by event id (JetStream msgID dedupe window helps).
 */
import { connect, headers as natsHeaders, type JetStreamClient, type NatsConnection } from 'nats';
import type { OutboxRecord, PgEventStore } from './event-store.js';

export interface OutboxSink { publish(record: OutboxRecord): Promise<void> }
export interface PublishReport { published: number; failed: number; errors: Array<{ outboxId: number; error: string }> }

export class OutboxPublisher {
  constructor(private readonly store: PgEventStore, private readonly sink: OutboxSink, private readonly opts: { batchSize?: number; tenantId?: string; maxAttempts?: number } = {}) {}

  /** One batch in outbox order; after a failure the rest of that tenant's batch is held back to keep per-tenant order. */
  async publishOnce(): Promise<PublishReport> {
    const errors: PublishReport['errors'] = [];
    const outcome = await this.store.processOutbox({ ...(this.opts.tenantId ? { tenantId: this.opts.tenantId } : {}), limit: this.opts.batchSize ?? 100 }, async (records) => {
      const published: number[] = [];
      const failed: Array<{ outboxId: number; error: string }> = [];
      const blocked = new Set<string>();
      for (const r of records) {
        if (blocked.has(r.tenantId)) continue;
        if (this.opts.maxAttempts !== undefined && r.attempts >= this.opts.maxAttempts) {
          failed.push({ outboxId: r.outboxId, error: `max attempts (${this.opts.maxAttempts}) reached — dead letter` });
          blocked.add(r.tenantId);
          continue;
        }
        try { await this.sink.publish(r); published.push(r.outboxId); } catch (e) {
          failed.push({ outboxId: r.outboxId, error: e instanceof Error ? e.message : String(e) });
          blocked.add(r.tenantId);
        }
      }
      errors.push(...failed);
      return { published, failed };
    });
    return { published: outcome.published.length, failed: outcome.failed.length, errors };
  }

  async drain(maxBatches = 1000): Promise<PublishReport> {
    const total: PublishReport = { published: 0, failed: 0, errors: [] };
    for (let i = 0; i < maxBatches; i++) {
      const r = await this.publishOnce();
      total.published += r.published; total.failed += r.failed; total.errors.push(...r.errors);
      if (r.published === 0) break;
    }
    return total;
  }
}

export class InMemoryOutboxSink implements OutboxSink {
  readonly received: OutboxRecord[] = [];
  failNext = 0;
  async publish(r: OutboxRecord) {
    if (this.failNext > 0) { this.failNext--; throw new Error('sink unavailable'); }
    this.received.push(r);
  }
}

/** NATS JetStream sink: subject from the outbox row (msn.<tenant>.<domain>.<event>), msgID = event id (dedupe). */
export class NatsJetStreamSink implements OutboxSink {
  private nc?: NatsConnection;
  private js?: JetStreamClient;
  constructor(private readonly url: string, private readonly stream: string) {}

  async connect(): Promise<void> {
    if (this.nc && !this.nc.isClosed()) return;
    this.nc = await connect({ servers: this.url, name: 'msn-platform-outbox', maxReconnectAttempts: -1 });
    const jsm = await this.nc.jetstreamManager();
    try { await jsm.streams.info(this.stream); } catch {
      await jsm.streams.add({ name: this.stream, subjects: ['msn.>'] });
    }
    this.js = this.nc.jetstream();
  }

  get connected(): boolean { return !!this.nc && !this.nc.isClosed(); }

  async publish(r: OutboxRecord): Promise<void> {
    if (!this.js) await this.connect();
    const h = natsHeaders();
    h.set('msn-event-id', r.eventId);
    h.set('msn-event-type', r.payload.eventType);
    h.set('msn-tenant', r.tenantId);
    await this.js!.publish(r.topic, new TextEncoder().encode(JSON.stringify(r.payload)), { msgID: r.eventId, headers: h });
  }

  async close(): Promise<void> { if (this.nc && !this.nc.isClosed()) await this.nc.drain(); }
}
