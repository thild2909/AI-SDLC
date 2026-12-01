/** PostgreSQL event log with per-tenant hash chain, idempotency keys and transactional outbox (docs/08 §4). */
import type { Db, SqlExecutor } from '../db/db.js';
import { iso, optStr, systemClock, type Clock } from '../common/util.js';
import { GENESIS_HASH, buildEnvelope, computeEntryHash, subjectFor, verifyEntries, type AppendInput, type ChainVerification, type StoredEvent } from './chain.js';
import { withSpan } from '../common/telemetry.js';

export interface AppendResult<P = unknown> { event: StoredEvent<P>; duplicate: boolean }
export interface EventQuery { taskId?: string; workItemId?: string; executionId?: string; correlationId?: string; eventType?: string; afterSeq?: number; limit?: number }
export interface OutboxRecord {
  outboxId: number; tenantId: string; eventId: string; topic: string; payload: StoredEvent;
  attempts: number; createdAt: string; publishedAt?: string; lastError?: string; nextAttemptAt?: string;
}
/**
 * Outcome of one claimed batch. `failed` rows stay in the outbox (retried at `retryAt`, exponential backoff); `dead` rows
 * exhausted their attempts and are MOVED to events.outbox_dead_letters so the tenant's stream continues. Only rows listed
 * in published/failed/dead count as attempted (held-back rows keep their attempt counter).
 */
export interface OutboxBatchOutcome {
  published: number[];
  failed: Array<{ outboxId: number; error: string; retryAt?: string }>;
  dead?: Array<{ outboxId: number; error: string }>;
}
export interface DeadLetterRecord {
  dlqId: number; outboxId: number; tenantId: string; eventId: string; topic: string; eventType: string; payload: StoredEvent;
  attempts: number; lastError?: string; createdAt: string; deadAt: string; requeuedAt?: string; requeuedBy?: string; requeuedOutboxId?: number;
}

const EVENT_COLS = `seq, event_id, tenant_id, event_type, event_version, project_id, work_item_id, task_id, execution_id,
  actor, occurred_at, correlation_id, causation_id, idempotency_key, payload, schema_ref, prev_hash, entry_hash`;
type Row = Record<string, unknown>;

export function rowToEvent(r: Row): StoredEvent {
  const e: StoredEvent = {
    seq: Number(r.seq), eventId: String(r.event_id), tenantId: String(r.tenant_id), eventType: String(r.event_type),
    eventVersion: Number(r.event_version), actor: String(r.actor), occurredAt: iso(r.occurred_at),
    correlationId: String(r.correlation_id), payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload,
    schemaRef: String(r.schema_ref), prevHash: String(r.prev_hash), entryHash: String(r.entry_hash),
  };
  const set = (k: keyof StoredEvent, v: unknown) => { const s = optStr(v); if (s !== undefined) (e as unknown as Record<string, unknown>)[k] = s; };
  set('projectId', r.project_id); set('workItemId', r.work_item_id); set('taskId', r.task_id); set('executionId', r.execution_id);
  set('causationId', r.causation_id); set('idempotencyKey', r.idempotency_key);
  return e;
}

function rowToOutbox(r: Row): OutboxRecord {
  const o: OutboxRecord = {
    outboxId: Number(r.outbox_id), tenantId: String(r.tenant_id), eventId: String(r.event_id), topic: String(r.topic),
    payload: (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as StoredEvent, attempts: Number(r.attempts), createdAt: iso(r.created_at),
  };
  if (r.published_at) o.publishedAt = iso(r.published_at);
  if (r.last_error) o.lastError = String(r.last_error);
  if (r.next_attempt_at) o.nextAttemptAt = iso(r.next_attempt_at);
  return o;
}

function rowToDeadLetter(r: Row): DeadLetterRecord {
  const payload = (typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload) as StoredEvent;
  const d: DeadLetterRecord = {
    dlqId: Number(r.dlq_id), outboxId: Number(r.outbox_id), tenantId: String(r.tenant_id), eventId: String(r.event_id), topic: String(r.topic),
    eventType: String(payload?.eventType ?? ''), payload, attempts: Number(r.attempts), createdAt: iso(r.created_at), deadAt: iso(r.dead_at),
  };
  if (r.last_error) d.lastError = String(r.last_error);
  if (r.requeued_at) d.requeuedAt = iso(r.requeued_at);
  if (r.requeued_by) d.requeuedBy = String(r.requeued_by);
  if (r.requeued_outbox_id !== null && r.requeued_outbox_id !== undefined) d.requeuedOutboxId = Number(r.requeued_outbox_id);
  return d;
}

async function findByIdempotencyKey(tx: SqlExecutor, tenantId: string, key: string): Promise<StoredEvent | null> {
  const k = await tx.query<{ event_id: string }>('SELECT event_id FROM events.idempotency_keys WHERE tenant_id = $1 AND idempotency_key = $2', [tenantId, key]);
  if (!k.rows[0]) return null;
  const e = await tx.query<Row>(`SELECT ${EVENT_COLS} FROM events.event_log WHERE tenant_id = $1 AND event_id = $2`, [tenantId, k.rows[0].event_id]);
  if (!e.rows[0]) throw new Error(`idempotency key ${key} points at missing event ${k.rows[0].event_id}`);
  return rowToEvent(e.rows[0]);
}

/**
 * Appends one event on an existing tenant-scoped transaction: idempotency check, per-tenant chain lock,
 * event row, idempotency key, outbox row (subject msn.<tenant>.<domain>.<event>) and chain head.
 */
export function appendEventTx<P>(tx: SqlExecutor, input: AppendInput<P>, clock: Clock = systemClock): Promise<AppendResult<P>> {
  // span `platform.event.append`: event type, tenant, seq, duplicate — never the payload
  return withSpan('platform.event.append', { 'msn.tenant_id': input.tenantId, 'msn.event.type': input.eventType }, async (span) => {
    const r = await appendEventTxUntraced(tx, input, clock);
    span.setAttributes({ 'msn.event.id': r.event.eventId, 'msn.event.seq': r.event.seq, 'msn.event.duplicate': r.duplicate });
    return r;
  });
}

async function appendEventTxUntraced<P>(tx: SqlExecutor, input: AppendInput<P>, clock: Clock): Promise<AppendResult<P>> {
  const base = buildEnvelope(input, clock);
  if (base.idempotencyKey) {
    const dup = await findByIdempotencyKey(tx, base.tenantId, base.idempotencyKey);
    if (dup) return { event: dup as StoredEvent<P>, duplicate: true };
  }
  await tx.query('INSERT INTO events.chain_heads (tenant_id, last_hash) VALUES ($1, $2) ON CONFLICT (tenant_id) DO NOTHING', [base.tenantId, GENESIS_HASH]);
  const head = await tx.query<{ last_hash: string }>('SELECT last_hash FROM events.chain_heads WHERE tenant_id = $1 FOR UPDATE', [base.tenantId]);
  if (!head.rows[0]) throw new Error(`cannot lock chain head for tenant ${base.tenantId}`);
  if (base.idempotencyKey) {
    const dup = await findByIdempotencyKey(tx, base.tenantId, base.idempotencyKey);
    if (dup) return { event: dup as StoredEvent<P>, duplicate: true };
  }
  const prevHash = head.rows[0].last_hash;
  const withPrev = { ...base, prevHash };
  const entryHash = computeEntryHash(withPrev);
  const ins = await tx.query<{ seq: string | number }>(
    `INSERT INTO events.event_log (event_id, tenant_id, event_type, event_version, project_id, work_item_id, task_id, execution_id,
       actor, occurred_at, correlation_id, causation_id, idempotency_key, payload, schema_ref, prev_hash, entry_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING seq`,
    [base.eventId, base.tenantId, base.eventType, base.eventVersion, base.projectId ?? null, base.workItemId ?? null, base.taskId ?? null,
      base.executionId ?? null, base.actor, base.occurredAt, base.correlationId, base.causationId ?? null, base.idempotencyKey ?? null,
      JSON.stringify(base.payload), base.schemaRef, prevHash, entryHash]);
  const seq = Number(ins.rows[0]!.seq);
  const event: StoredEvent<P> = { ...withPrev, seq, entryHash };
  if (base.idempotencyKey) {
    await tx.query('INSERT INTO events.idempotency_keys (tenant_id, idempotency_key, event_id, created_at) VALUES ($1,$2,$3,$4)', [base.tenantId, base.idempotencyKey, base.eventId, base.occurredAt]);
  }
  await tx.query('INSERT INTO events.outbox (tenant_id, event_id, topic, payload, created_at) VALUES ($1,$2,$3,$4,$5)',
    [event.tenantId, event.eventId, subjectFor(event), JSON.stringify(event), base.occurredAt]);
  await tx.query('UPDATE events.chain_heads SET last_hash = $2, last_seq = $3, entry_count = entry_count + 1, updated_at = $4 WHERE tenant_id = $1',
    [event.tenantId, entryHash, seq, base.occurredAt]);
  return { event, duplicate: false };
}

export class PgEventStore {
  constructor(private readonly db: Db, private readonly clock: Clock = systemClock) {}

  append<P>(input: AppendInput<P>, tx?: SqlExecutor): Promise<AppendResult<P>> {
    if (tx) return appendEventTx(tx, input, this.clock);
    return this.db.withTenant(input.tenantId, (t) => appendEventTx(t, input, this.clock));
  }

  getById(tenantId: string, eventId: string): Promise<StoredEvent | null> {
    return this.db.withTenant(tenantId, async (tx) => {
      const r = await tx.query<Row>(`SELECT ${EVENT_COLS} FROM events.event_log WHERE event_id = $1`, [eventId]);
      return r.rows[0] ? rowToEvent(r.rows[0]) : null;
    });
  }

  query(tenantId: string, q: EventQuery = {}): Promise<StoredEvent[]> {
    const where = ['TRUE'];
    const params: unknown[] = [];
    const add = (col: string, v: unknown, op = '=') => { params.push(v); where.push(`${col} ${op} $${params.length}`); };
    if (q.taskId !== undefined) add('task_id', q.taskId);
    if (q.workItemId !== undefined) add('work_item_id', q.workItemId);
    if (q.executionId !== undefined) add('execution_id', q.executionId);
    if (q.correlationId !== undefined) add('correlation_id', q.correlationId);
    if (q.eventType !== undefined) add('event_type', q.eventType);
    if (q.afterSeq !== undefined) add('seq', q.afterSeq, '>');
    let sql = `SELECT ${EVENT_COLS} FROM events.event_log WHERE ${where.join(' AND ')} ORDER BY seq`;
    params.push(Math.min(q.limit ?? 1000, 5000));
    sql += ` LIMIT $${params.length}`;
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(sql, params)).rows.map(rowToEvent));
  }

  verifyChain(tenantId: string): Promise<ChainVerification> {
    return this.db.withTenant(tenantId, async (tx) => {
      const rows = (await tx.query<Row>(`SELECT ${EVENT_COLS} FROM events.event_log ORDER BY seq`)).rows.map(rowToEvent);
      const head = await tx.query<{ last_hash: string; entry_count: string | number }>('SELECT last_hash, entry_count FROM events.chain_heads WHERE tenant_id = $1', [tenantId]);
      const h = head.rows[0] ? { lastHash: head.rows[0].last_hash, count: Number(head.rows[0].entry_count) } : { lastHash: GENESIS_HASH, count: 0 };
      return verifyEntries(tenantId, rows, h);
    });
  }

  /**
   * Claims up to `limit` unpublished outbox rows (FOR UPDATE SKIP LOCKED, so several relays can run), lets
   * `handler` publish them and records the outcome. Without `tenantId` this is the system-wide relay (owner role).
   */
  processOutbox(opts: { tenantId?: string; limit: number }, handler: (records: OutboxRecord[]) => Promise<OutboxBatchOutcome>): Promise<OutboxBatchOutcome> {
    const run = async (tx: SqlExecutor) => {
      const now = this.clock.now().toISOString();
      const params: unknown[] = [opts.limit, now];
      // a row in backoff holds back itself AND every later row of its tenant (per-tenant order)
      let where = `o.published_at IS NULL AND NOT EXISTS (SELECT 1 FROM events.outbox b WHERE b.tenant_id = o.tenant_id AND b.published_at IS NULL
        AND b.outbox_id <= o.outbox_id AND b.next_attempt_at IS NOT NULL AND b.next_attempt_at > $2::timestamptz)`;
      if (opts.tenantId) { params.push(opts.tenantId); where += ' AND o.tenant_id = $3'; }
      const rows = (await tx.query<Row>(`SELECT o.* FROM events.outbox o WHERE ${where} ORDER BY o.outbox_id LIMIT $1 FOR UPDATE OF o SKIP LOCKED`, params)).rows.map(rowToOutbox);
      if (!rows.length) return { published: [], failed: [], dead: [] };
      const outcome = await handler(rows);
      const ids = new Set(rows.map((r) => r.outboxId));
      const published = outcome.published.filter((id) => ids.has(id));
      const failed = outcome.failed.filter((f) => ids.has(f.outboxId));
      const dead = (outcome.dead ?? []).filter((f) => ids.has(f.outboxId));
      const attempted = [...published, ...failed.map((f) => f.outboxId), ...dead.map((f) => f.outboxId)];
      if (attempted.length) await tx.query('UPDATE events.outbox SET attempts = attempts + 1 WHERE outbox_id = ANY($1::bigint[])', [attempted]);
      if (published.length) await tx.query('UPDATE events.outbox SET published_at = $2, last_error = NULL, next_attempt_at = NULL WHERE outbox_id = ANY($1::bigint[])', [published, now]);
      for (const f of failed) await tx.query('UPDATE events.outbox SET last_error = $2, next_attempt_at = $3 WHERE outbox_id = $1', [f.outboxId, f.error.slice(0, 2000), f.retryAt ?? null]);
      for (const f of dead) {
        const rec = rows.find((r) => r.outboxId === f.outboxId)!;
        // system relay: scope the insert to the row's tenant (the DLQ table forces RLS)
        if (!opts.tenantId) await tx.query(`SELECT set_config('app.tenant_id', $1, true)`, [rec.tenantId]);
        await tx.query(
          `INSERT INTO events.outbox_dead_letters (outbox_id, tenant_id, event_id, topic, payload, attempts, last_error, created_at, dead_at)
           SELECT outbox_id, tenant_id, event_id, topic, payload, attempts, $2, created_at, $3 FROM events.outbox WHERE outbox_id = $1
           ON CONFLICT (outbox_id) DO NOTHING`, [f.outboxId, f.error.slice(0, 2000), now]);
        await tx.query('DELETE FROM events.outbox WHERE outbox_id = $1', [f.outboxId]);
      }
      return { published, failed, dead };
    };
    return opts.tenantId ? this.db.withTenant(opts.tenantId, run) : this.db.system(run);
  }

  /** Dead letters of one tenant, newest first (admin). `pendingOnly` hides rows that were already requeued. */
  listDeadLetters(tenantId: string, opts: { pendingOnly?: boolean; limit?: number } = {}): Promise<DeadLetterRecord[]> {
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(
      `SELECT * FROM events.outbox_dead_letters ${opts.pendingOnly ? 'WHERE requeued_at IS NULL' : ''} ORDER BY dlq_id DESC LIMIT $1`,
      [Math.min(Math.max(opts.limit ?? 100, 1), 500)])).rows.map(rowToDeadLetter));
  }

  /**
   * Requeue a dead letter: appends a fresh outbox row (end of the tenant's stream, attempts 0) with the same event id —
   * consumers dedupe by event id — and stamps the DLQ row. A dead letter is requeued at most once.
   */
  requeueDeadLetter(tenantId: string, dlqId: number, by: string): Promise<{ dlq: DeadLetterRecord; outboxId: number } | null> {
    return this.db.withTenant(tenantId, async (tx) => {
      const r = await tx.query<Row>('SELECT * FROM events.outbox_dead_letters WHERE dlq_id = $1 FOR UPDATE', [dlqId]);
      const row = r.rows[0];
      if (!row) return null;
      if (row.requeued_at) throw Object.assign(new Error(`dead letter ${dlqId} was already requeued`), { code: 'ALREADY_REQUEUED' });
      const now = this.clock.now().toISOString();
      const ins = await tx.query<{ outbox_id: string | number }>(
        'INSERT INTO events.outbox (tenant_id, event_id, topic, payload, created_at) VALUES ($1,$2,$3,$4,$5) RETURNING outbox_id',
        [row.tenant_id, row.event_id, row.topic, typeof row.payload === 'string' ? row.payload : JSON.stringify(row.payload), now]);
      const outboxId = Number(ins.rows[0]!.outbox_id);
      const upd = await tx.query<Row>('UPDATE events.outbox_dead_letters SET requeued_at = $2, requeued_by = $3, requeued_outbox_id = $4 WHERE dlq_id = $1 RETURNING *', [dlqId, now, by, outboxId]);
      return { dlq: rowToDeadLetter(upd.rows[0]!), outboxId };
    });
  }

  listOutbox(tenantId: string, opts: { unpublishedOnly?: boolean } = {}): Promise<OutboxRecord[]> {
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(
      `SELECT * FROM events.outbox ${opts.unpublishedOnly ? 'WHERE published_at IS NULL' : ''} ORDER BY outbox_id`)).rows.map(rowToOutbox));
  }
}
