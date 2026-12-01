/** PostgreSQL event log with per-tenant hash chain, idempotency keys and transactional outbox (docs/08 §4). */
import type { Db, SqlExecutor } from '../db/db.js';
import { iso, optStr, systemClock, type Clock } from '../common/util.js';
import { GENESIS_HASH, buildEnvelope, computeEntryHash, subjectFor, verifyEntries, type AppendInput, type ChainVerification, type StoredEvent } from './chain.js';

export interface AppendResult<P = unknown> { event: StoredEvent<P>; duplicate: boolean }
export interface EventQuery { taskId?: string; workItemId?: string; executionId?: string; correlationId?: string; eventType?: string; afterSeq?: number; limit?: number }
export interface OutboxRecord {
  outboxId: number; tenantId: string; eventId: string; topic: string; payload: StoredEvent;
  attempts: number; createdAt: string; publishedAt?: string; lastError?: string;
}
export interface OutboxBatchOutcome { published: number[]; failed: Array<{ outboxId: number; error: string }> }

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
  return o;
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
export async function appendEventTx<P>(tx: SqlExecutor, input: AppendInput<P>, clock: Clock = systemClock): Promise<AppendResult<P>> {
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
      const params: unknown[] = [opts.limit];
      let where = 'published_at IS NULL';
      if (opts.tenantId) { params.push(opts.tenantId); where += ' AND tenant_id = $2'; }
      const rows = (await tx.query<Row>(`SELECT * FROM events.outbox WHERE ${where} ORDER BY outbox_id LIMIT $1 FOR UPDATE SKIP LOCKED`, params)).rows.map(rowToOutbox);
      if (!rows.length) return { published: [], failed: [] };
      const outcome = await handler(rows);
      const ids = rows.map((r) => r.outboxId);
      await tx.query('UPDATE events.outbox SET attempts = attempts + 1 WHERE outbox_id = ANY($1::bigint[])', [ids]);
      const published = outcome.published.filter((id) => ids.includes(id));
      if (published.length) await tx.query('UPDATE events.outbox SET published_at = $2, last_error = NULL WHERE outbox_id = ANY($1::bigint[])', [published, this.clock.now().toISOString()]);
      for (const f of outcome.failed) await tx.query('UPDATE events.outbox SET last_error = $2 WHERE outbox_id = $1', [f.outboxId, f.error.slice(0, 2000)]);
      return outcome;
    };
    return opts.tenantId ? this.db.withTenant(opts.tenantId, run) : this.db.system(run);
  }

  listOutbox(tenantId: string, opts: { unpublishedOnly?: boolean } = {}): Promise<OutboxRecord[]> {
    return this.db.withTenant(tenantId, async (tx) => (await tx.query<Row>(
      `SELECT * FROM events.outbox ${opts.unpublishedOnly ? 'WHERE published_at IS NULL' : ''} ORDER BY outbox_id`)).rows.map(rowToOutbox));
  }
}
