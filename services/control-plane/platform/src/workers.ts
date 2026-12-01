/** Background loops: outbox relay → NATS, inbox SLA sweep, lease reaper. Plain classes; started/stopped by Nest lifecycle hooks. */
import type pino from 'pino';
import type { Db } from './db/db.js';
import type { Metrics } from './metrics/metrics.js';
import { OutboxPublisher, type OutboxSink } from './events/outbox.js';
import type { PgEventStore } from './events/event-store.js';
import type { InboxService } from './inbox/inbox.service.js';
import type { WorkflowService } from './work/workflows.service.js';

abstract class Loop {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private stopped = true;
  constructor(protected readonly intervalMs: number, protected readonly log?: pino.Logger) {}
  protected abstract tick(): Promise<void>;
  start() {
    if (!this.stopped || this.intervalMs <= 0) return;
    this.stopped = false;
    const run = () => {
      if (this.stopped) return;
      this.running = this.tick().catch((e) => this.log?.warn({ err: e instanceof Error ? e.message : String(e) }, `${this.constructor.name} tick failed`)).finally(() => {
        this.running = undefined;
        if (!this.stopped) this.timer = setTimeout(run, this.intervalMs);
      });
    };
    this.timer = setTimeout(run, this.intervalMs);
  }
  async stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); await this.running; }
}

/** System-wide relay (owner role; FOR UPDATE SKIP LOCKED so replicas can run side by side). */
export class OutboxRelay extends Loop {
  private readonly publisher: OutboxPublisher;
  lastError?: string;
  constructor(store: PgEventStore, private readonly sink: OutboxSink, intervalMs: number, batch: number, private readonly metrics?: Metrics, log?: pino.Logger,
    retry: { maxAttempts?: number; backoffBaseMs?: number; backoffMaxMs?: number } = {}) {
    super(intervalMs, log);
    this.publisher = new OutboxPublisher(store, sink, {
      batchSize: batch, ...retry,
      onDeadLetter: (d) => {
        this.metrics?.outboxDeadLettered.inc({ event_type: d.eventType || 'unknown' });
        this.log?.error({ tenantId: d.tenantId, outboxId: d.outboxId, eventId: d.eventId, eventType: d.eventType, attempts: d.attempts, err: d.error }, 'outbox row moved to the dead-letter queue');
      },
    });
  }
  protected async tick() {
    const r = await this.publisher.drain(20);
    if (r.published) this.metrics?.outboxPublished.inc({}, r.published);
    if (r.failed) { this.metrics?.outboxFailed.inc({}, r.failed); this.lastError = r.errors[0]?.error; }
  }
  drainOnce() { return this.publisher.drain(50); }
}

async function activeTenants(db: Db, sql: string): Promise<string[]> {
  return db.system(async (tx) => (await tx.query<{ tenant_id: string }>(sql)).rows.map((r) => r.tenant_id));
}

/** Runs `fn` per tenant; one failing tenant is logged and never aborts the sweep for the tenants after it. */
export async function forEachTenant(tenants: readonly string[], fn: (tenantId: string) => Promise<unknown>, log: pino.Logger | undefined, what: string): Promise<{ failed: string[] }> {
  const failed: string[] = [];
  for (const t of tenants) {
    try { await fn(t); } catch (e) {
      failed.push(t);
      log?.warn({ tenantId: t, err: e instanceof Error ? e.message : String(e) }, `${what} failed for tenant`);
    }
  }
  return { failed };
}

export class InboxSweeper extends Loop {
  constructor(private readonly db: Db, private readonly inbox: InboxService, intervalMs: number, log?: pino.Logger) { super(intervalMs, log); }
  protected async tick() {
    await forEachTenant(await activeTenants(this.db, `SELECT DISTINCT tenant_id FROM exec.inbox_items WHERE status = 'open'`), (t) => this.inbox.sweep(t), this.log, 'inbox SLA sweep');
  }
}

export class LeaseReaper extends Loop {
  constructor(private readonly db: Db, private readonly workflows: WorkflowService, intervalMs: number, log?: pino.Logger) { super(intervalMs, log); }
  protected async tick() {
    await forEachTenant(await activeTenants(this.db, 'SELECT DISTINCT tenant_id FROM work.task_leases WHERE expires_at <= now()'), (t) => this.workflows.recoverExpiredLeases(t), this.log, 'lease recovery');
  }
}
