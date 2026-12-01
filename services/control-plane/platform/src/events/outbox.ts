/**
 * Outbox relay (docs/08 §4): drains events.outbox to a sink (NATS JetStream). At-least-once: a row is marked
 * published only after the sink acknowledged it; consumers dedupe by event id (JetStream msgID dedupe window helps).
 */
import { connect, headers as natsHeaders, type JetStreamClient, type NatsConnection } from 'nats';
import type { OutboxRecord, PgEventStore } from './event-store.js';
import { SpanKind } from '@opentelemetry/api';
import { injectTraceContext, withSpan } from '../common/telemetry.js';

export interface OutboxSink { publish(record: OutboxRecord): Promise<void> }
export interface DeadLetteredRow { outboxId: number; tenantId: string; eventId: string; eventType: string; attempts: number; error: string }
export interface PublishReport { published: number; failed: number; deadLettered: number; errors: Array<{ outboxId: number; error: string }>; dead: DeadLetteredRow[] }
/** The part of the event store the relay needs (PgEventStore; faked in unit tests). */
export type OutboxStore = Pick<PgEventStore, 'processOutbox'>;

export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 10;
export interface OutboxPublisherOptions {
  batchSize?: number; tenantId?: string;
  /** Publish attempts before a row is moved to the dead-letter queue (default 10). */
  maxAttempts?: number;
  /** Exponential backoff between attempts of one row: base·2^(attempts-1), capped (defaults 1 s / 5 min). */
  backoffBaseMs?: number; backoffMaxMs?: number;
  now?: () => Date;
  onDeadLetter?: (row: DeadLetteredRow) => void;
}

/** Delay before attempt n+1 after n failed attempts (n ≥ 1). */
export function outboxBackoffMs(failedAttempts: number, baseMs = 1000, maxMs = 300_000): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, Math.min(failedAttempts - 1, 30)));
}

export class OutboxPublisher {
  readonly maxAttempts: number;
  constructor(private readonly store: OutboxStore, private readonly sink: OutboxSink, private readonly opts: OutboxPublisherOptions = {}) {
    this.maxAttempts = Math.max(1, opts.maxAttempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS);
  }

  /**
   * One batch in outbox order. A failure holds back the rest of that tenant's batch (per-tenant order) and schedules a
   * retry with exponential backoff; once a row has failed `maxAttempts` times it is moved to the dead-letter queue and
   * the tenant's stream continues with the next row.
   */
  async publishOnce(): Promise<PublishReport> {
    const errors: PublishReport['errors'] = [];
    const dead: DeadLetteredRow[] = [];
    const now = () => (this.opts.now ? this.opts.now() : new Date());
    const outcome = await this.store.processOutbox({ ...(this.opts.tenantId ? { tenantId: this.opts.tenantId } : {}), limit: this.opts.batchSize ?? 100 }, async (records) => {
      const published: number[] = [];
      const failed: Array<{ outboxId: number; error: string; retryAt: string }> = [];
      const deadRows: Array<{ outboxId: number; error: string }> = [];
      const blocked = new Set<string>();
      for (const r of records) {
        if (blocked.has(r.tenantId)) continue;
        try { await this.sink.publish(r); published.push(r.outboxId); } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          const attempts = r.attempts + 1;
          if (attempts >= this.maxAttempts) {
            const msg = `dead-lettered after ${attempts} attempt(s): ${error}`;
            deadRows.push({ outboxId: r.outboxId, error: msg });
            dead.push({ outboxId: r.outboxId, tenantId: r.tenantId, eventId: r.eventId, eventType: r.payload?.eventType ?? '', attempts, error: msg });
            continue; // the poison row leaves the stream: later rows of this tenant go on
          }
          failed.push({ outboxId: r.outboxId, error, retryAt: new Date(now().getTime() + outboxBackoffMs(attempts, this.opts.backoffBaseMs, this.opts.backoffMaxMs)).toISOString() });
          blocked.add(r.tenantId);
        }
      }
      errors.push(...failed.map((f) => ({ outboxId: f.outboxId, error: f.error })), ...deadRows);
      return { published, failed, dead: deadRows };
    });
    const movedIds = new Set((outcome.dead ?? []).map((d) => d.outboxId));
    const moved = dead.filter((d) => movedIds.has(d.outboxId));
    for (const d of moved) this.opts.onDeadLetter?.(d);
    return { published: outcome.published.length, failed: outcome.failed.length, deadLettered: moved.length, errors, dead: moved };
  }

  async drain(maxBatches = 1000): Promise<PublishReport> {
    const total: PublishReport = { published: 0, failed: 0, deadLettered: 0, errors: [], dead: [] };
    for (let i = 0; i < maxBatches; i++) {
      const r = await this.publishOnce();
      total.published += r.published; total.failed += r.failed; total.deadLettered += r.deadLettered; total.errors.push(...r.errors); total.dead.push(...r.dead);
      if (r.published === 0 && r.deadLettered === 0) break;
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
    // no NATS auto-instrumentation exists for nats.js: manual PRODUCER span + W3C traceparent in the message headers
    await withSpan(`${r.topic} publish`, {
      'messaging.system': 'nats', 'messaging.operation.type': 'send', 'messaging.destination.name': r.topic, 'messaging.message.id': r.eventId,
      'msn.tenant_id': r.tenantId, 'msn.event.type': r.payload.eventType,
    }, async () => {
      const h = natsHeaders();
      h.set('msn-event-id', r.eventId);
      h.set('msn-event-type', r.payload.eventType);
      h.set('msn-tenant', r.tenantId);
      injectTraceContext(h);
      await this.js!.publish(r.topic, new TextEncoder().encode(JSON.stringify(r.payload)), { msgID: r.eventId, headers: h });
    }, SpanKind.PRODUCER);
  }

  async close(): Promise<void> { if (this.nc && !this.nc.isClosed()) await this.nc.drain(); }
}
