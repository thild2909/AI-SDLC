/** Outbox relay: max attempts + exponential backoff + dead-letter queue (unit, fake store mirroring PgEventStore.processOutbox). */
import { describe, expect, it } from 'vitest';
import type { OutboxBatchOutcome, OutboxRecord } from '../src/events/event-store.js';
import { InMemoryOutboxSink, OutboxPublisher, outboxBackoffMs, type OutboxStore } from '../src/events/outbox.js';
import { Metrics } from '../src/metrics/metrics.js';
import { OutboxRelay } from '../src/workers.js';

class FakeOutboxStore implements OutboxStore {
  rows: OutboxRecord[] = [];
  dead: Array<OutboxRecord & { error: string }> = [];
  private seq = 0;
  constructor(public now: Date = new Date('2026-12-01T00:00:00Z')) {}
  add(tenantId: string, eventType: string) {
    const id = ++this.seq;
    this.rows.push({ outboxId: id, tenantId, eventId: `ev_${id}`, topic: `msn.${tenantId}.${eventType}`, attempts: 0, createdAt: this.now.toISOString(), payload: { eventType } as OutboxRecord['payload'] });
    return id;
  }
  async processOutbox(opts: { tenantId?: string; limit: number }, handler: (r: OutboxRecord[]) => Promise<OutboxBatchOutcome>): Promise<OutboxBatchOutcome> {
    const pending = this.rows.filter((r) => !r.publishedAt && (!opts.tenantId || r.tenantId === opts.tenantId));
    const inBackoff = (r: OutboxRecord) => !!r.nextAttemptAt && new Date(r.nextAttemptAt) > this.now;
    const claim = pending.filter((r) => !pending.some((b) => b.tenantId === r.tenantId && b.outboxId <= r.outboxId && inBackoff(b))).slice(0, opts.limit);
    if (!claim.length) return { published: [], failed: [], dead: [] };
    const out = await handler(claim.map((r) => ({ ...r })));
    for (const id of [...out.published, ...out.failed.map((f) => f.outboxId), ...(out.dead ?? []).map((d) => d.outboxId)]) this.rows.find((r) => r.outboxId === id)!.attempts++;
    for (const id of out.published) { const r = this.rows.find((x) => x.outboxId === id)!; r.publishedAt = this.now.toISOString(); delete r.nextAttemptAt; }
    for (const f of out.failed) { const r = this.rows.find((x) => x.outboxId === f.outboxId)!; r.lastError = f.error; if (f.retryAt) r.nextAttemptAt = f.retryAt; }
    for (const d of out.dead ?? []) { const r = this.rows.find((x) => x.outboxId === d.outboxId)!; this.dead.push({ ...r, error: d.error }); this.rows = this.rows.filter((x) => x !== r); }
    return out;
  }
}

/** Sink that fails for selected event types (a "poison" event). */
class PoisonSink extends InMemoryOutboxSink {
  constructor(private readonly poison: Set<string>) { super(); }
  override async publish(r: OutboxRecord) {
    if (this.poison.has(r.payload.eventType)) throw new Error(`schema rejected ${r.payload.eventType}`);
    return super.publish(r);
  }
}

describe('outbox dead-letter queue', () => {
  it('backoff is exponential and capped', () => {
    expect([1, 2, 3, 4].map((n) => outboxBackoffMs(n, 1000, 5000))).toEqual([1000, 2000, 4000, 5000]);
    expect(outboxBackoffMs(60, 1000, 300_000)).toBe(300_000);
  });

  it('a poison row is retried with backoff, held back rows keep their attempt counter, and after maxAttempts it is dead-lettered so the tenant stream continues', async () => {
    const store = new FakeOutboxStore();
    const sink = new PoisonSink(new Set(['bad.event']));
    const dead: string[] = [];
    const pub = new OutboxPublisher(store, sink, { maxAttempts: 3, backoffBaseMs: 1000, backoffMaxMs: 10_000, now: () => store.now, onDeadLetter: (d) => dead.push(d.eventId) });
    store.add('ta', 'work_item.created');
    const poisonId = store.add('ta', 'bad.event');
    const afterId = store.add('ta', 'work_item.state_changed');
    store.add('tb', 'other.event');

    let r = await pub.publishOnce();
    expect(r).toMatchObject({ published: 2, failed: 1, deadLettered: 0 }); // ta#1 + tb; ta#2 fails, ta#3 held back
    expect(store.rows.find((x) => x.outboxId === afterId)!.attempts).toBe(0);
    expect(store.rows.find((x) => x.outboxId === poisonId)!.nextAttemptAt).toBe(new Date(store.now.getTime() + 1000).toISOString());

    // still in backoff: nothing of tenant ta is attempted (order kept)
    r = await pub.publishOnce();
    expect(r.published + r.failed).toBe(0);

    store.now = new Date(store.now.getTime() + 1000);
    r = await pub.publishOnce();
    expect(r).toMatchObject({ published: 0, failed: 1 });
    expect(store.rows.find((x) => x.outboxId === poisonId)!.nextAttemptAt).toBe(new Date(store.now.getTime() + 2000).toISOString());

    store.now = new Date(store.now.getTime() + 2000);
    r = await pub.publishOnce();
    expect(r).toMatchObject({ deadLettered: 1, published: 1 }); // 3rd failure ⇒ DLQ, the next row of ta goes out in the same batch
    expect(dead).toEqual([`ev_${poisonId}`]);
    expect(store.dead[0]).toMatchObject({ outboxId: poisonId, attempts: 3 });
    expect(store.dead[0]!.error).toMatch(/dead-lettered after 3 attempt\(s\): schema rejected bad.event/);
    expect(store.rows.some((x) => x.outboxId === poisonId)).toBe(false);
    expect(sink.received.map((x) => x.payload.eventType)).toEqual(['work_item.created', 'other.event', 'work_item.state_changed']);
  });

  it('the relay defaults to 10 attempts and emits a metric per dead letter', async () => {
    const store = new FakeOutboxStore(new Date(Date.now() + 3_600_000)); // the relay uses the wall clock: zero backoff is always due
    const metrics = new Metrics();
    const relay = new OutboxRelay(store as never, new PoisonSink(new Set(['bad.event'])), 0, 10, metrics, undefined, { backoffBaseMs: 0 });
    store.add('ta', 'bad.event');
    for (let i = 0; i < 9; i++) await relay.drainOnce();
    expect(store.dead).toHaveLength(0);
    await relay.drainOnce();
    expect(store.dead).toHaveLength(1);
    expect(metrics.render()).toMatch(/msn_outbox_dead_lettered_total\{event_type="bad.event"\} 1/);
  });
});
