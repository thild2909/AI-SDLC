/** Background loops: outbox relay → NATS, inbox SLA sweep, lease reaper. Plain classes; started/stopped by Nest lifecycle hooks. */
import type pino from 'pino';
import type { Db } from './db/db.js';
import type { Metrics } from './metrics/metrics.js';
import { OutboxPublisher, type OutboxSink } from './events/outbox.js';
import type { PgEventStore } from './events/event-store.js';
import type { AutopilotDecider } from './inbox/autopilot.js';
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

/** Work items the decider acts on: autopilot on, or the project is in `requester` autonomy mode (0045). */
const DECIDER_SCOPE = `(w.autopilot OR EXISTS (SELECT 1 FROM core.projects p WHERE p.project_id = w.project_id AND p.tenant_id = w.tenant_id AND p.autonomy_mode = 'requester')
    OR EXISTS (SELECT 1 FROM work.project_runs r WHERE r.tenant_id = w.tenant_id AND r.project_id = w.project_id AND r.mode = 'requester' AND r.status IN ('starting','running','waiting_user')))`;

/** Tenants with open Inbox items on autopilot / requester-mode work items (owner role: cross-tenant discovery only, decisions run under RLS). */
export const AUTOPILOT_TENANTS_SQL = `SELECT DISTINCT i.tenant_id FROM exec.inbox_items i JOIN work.work_items w ON w.work_item_id = i.work_item_id AND w.tenant_id = i.tenant_id
  WHERE i.status = 'open' AND ${DECIDER_SCOPE}`;

/** Open SE0–SE1 approvals of autopilot work items (the fast autopilot loop). */
export const AUTOPILOT_SANDBOX_TENANTS_SQL = `SELECT DISTINCT i.tenant_id FROM exec.inbox_items i JOIN work.work_items w ON w.work_item_id = i.work_item_id AND w.tenant_id = i.tenant_id
  WHERE i.status = 'open' AND i.kind = 'approval' AND i.payload->>'sideEffectClass' IN ('SE0', 'SE1') AND ${DECIDER_SCOPE}`;

export class InboxSweeper extends Loop {
  constructor(private readonly db: Db, private readonly inbox: InboxService, intervalMs: number, log?: pino.Logger, private readonly autopilot?: AutopilotDecider,
    private readonly signals?: { retryFailedSignals(): Promise<number>; resubmitPending?(): Promise<{ submitted: number; failed: number }> }) { super(intervalMs, log); }
  protected async tick() {
    // stories whose submit failed while the orchestrator / Temporal was down are re-submitted once it is back
    if (this.signals?.resubmitPending) {
      const r = await this.signals.resubmitPending().catch((e: unknown) => { this.log?.warn({ err: e instanceof Error ? e.message : String(e) }, 'pending_submit re-submit failed'); return { submitted: 0, failed: 0 }; });
      if (r.submitted || r.failed) this.log?.info(r, 're-submitted pending work items to the orchestrator');
    }
    // orchestrator signals whose delivery failed (LifecycleService.signal) are re-sent first
    if (this.signals) {
      const n = await this.signals.retryFailedSignals().catch((e: unknown) => { this.log?.warn({ err: e instanceof Error ? e.message : String(e) }, 'signal retry failed'); return 0; });
      if (n) this.log?.info({ delivered: n }, 're-delivered orchestrator signals');
    }
    await forEachTenant(await activeTenants(this.db, `SELECT DISTINCT tenant_id FROM exec.inbox_items WHERE status = 'open'`), (t) => this.inbox.sweep(t), this.log, 'inbox SLA sweep');
    // autopilot (console Autonomous mode): decide open items of autopilot work items — per tenant, isolated, logged
    if (this.autopilot) {
      const ap = this.autopilot;
      await forEachTenant(await activeTenants(this.db, AUTOPILOT_TENANTS_SQL), async (t) => {
        const r = await ap.sweep(t);
        if (r.length) this.log?.info({ tenantId: t, decided: r.filter((x) => x.outcome === 'decided').length, outcomes: r }, 'autopilot sweep');
      }, this.log, 'autopilot sweep');
    }
  }
}

/**
 * Fast autopilot loop for SE0–SE1 approvals (in-sandbox tool calls the agent's pre-tool hook waits on inline): the
 * regular inbox sweep runs every MSN_INBOX_SWEEP_INTERVAL_MS (60 s), which swamped MSN_AUTOPILOT_SANDBOX_GRACE_SEC.
 */
export class AutopilotFastLoop extends Loop {
  constructor(private readonly db: Db, private readonly autopilot: AutopilotDecider, intervalMs: number, log?: pino.Logger) { super(intervalMs, log); }
  protected async tick() {
    await forEachTenant(await activeTenants(this.db, AUTOPILOT_SANDBOX_TENANTS_SQL), async (t) => {
      const r = await this.autopilot.sweep(t, { sandboxOnly: true });
      if (r.length) this.log?.info({ tenantId: t, decided: r.filter((x) => x.outcome === 'decided').length, outcomes: r }, 'autopilot sandbox sweep');
    }, this.log, 'autopilot sandbox sweep');
  }
}

export class LeaseReaper extends Loop {
  constructor(private readonly db: Db, private readonly workflows: WorkflowService, intervalMs: number, log?: pino.Logger) { super(intervalMs, log); }
  protected async tick() {
    await forEachTenant(await activeTenants(this.db, 'SELECT DISTINCT tenant_id FROM work.task_leases WHERE expires_at <= now()'), (t) => this.workflows.recoverExpiredLeases(t), this.log, 'lease recovery');
  }
}

/** Monitoring (SDLC stage 8): probes the health URL of deployed environments, tenant by tenant (monitoring/monitoring.service.ts pollAllTenants). */
export class HealthPollLoop extends Loop {
  constructor(private readonly sweep: () => Promise<{ tenants: number; failed: string[] }>, intervalMs: number, log?: pino.Logger) { super(intervalMs, log); }
  protected async tick() {
    const r = await this.sweep();
    if (r.failed.length) this.log?.warn({ failed: r.failed, tenants: r.tenants }, 'health poll failed for some tenants');
  }
}

/** Autonomous incident recovery (monitoring/remediation.ts): gated automatic rollbacks + recovery verification / escalation. */
export class AutoRemediationLoop extends Loop {
  constructor(private readonly sweep: () => Promise<{ tenants: number; failed: string[] }>, intervalMs: number, log?: pino.Logger) { super(intervalMs, log); }
  protected async tick() {
    const r = await this.sweep();
    if (r.failed.length) this.log?.warn({ failed: r.failed, tenants: r.tenants }, 'auto-remediation sweep failed for some tenants');
  }
}
