/**
 * Every admin state change = one hash-chained event (events.event_log + outbox, same transaction) + one row in the
 * append-only admin.audit_log that references the event id. Details are redacted: secret material never reaches either.
 */
import { ulid } from 'ulid';
import type { SqlExecutor } from '../db/db.js';
import { iso } from '../common/util.js';
import type { EventSink } from '../events/sink.js';

export type AdminIdPrefix = 'usr' | 'inv' | 'team' | 'rb' | 'ses' | 'pat' | 'sec' | 'int' | 'aud' | 'rst';
export const adminId = (p: AdminIdPrefix) => `${p}_${ulid().toLowerCase()}`;

export interface AdminActor { tenantId: string; actor: string; userId?: string | undefined; roles: string[] }

const SECRET_KEYS = /secret|token|password|private|key|webhook|verifier|credential/i;
/** Drop anything that looks like secret material from audit/event payloads (defence in depth). */
export function redact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = SECRET_KEYS.test(k) && typeof x === 'string' ? '[redacted]' : redact(x);
    return out;
  }
  return v;
}

export interface AdminChange { action: string; targetKind: string; targetId: string; detail?: Record<string, unknown>; projectId?: string }

export async function recordChange(tx: SqlExecutor, events: EventSink, a: AdminActor, c: AdminChange): Promise<string> {
  const eventId = `evt_${ulid().toLowerCase()}`;
  const detail = redact(c.detail ?? {}) as Record<string, unknown>;
  await events.emit({
    eventId, eventType: `admin.${c.action}`, tenantId: a.tenantId, actor: a.actor,
    payload: { targetKind: c.targetKind, targetId: c.targetId, ...detail }, ...(c.projectId ? { projectId: c.projectId } : {}),
  }, { tenantId: a.tenantId, tx });
  await tx.query('INSERT INTO admin.audit_log (audit_id, tenant_id, actor, action, target_kind, target_id, event_id, detail) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [adminId('aud'), a.tenantId, a.actor, c.action, c.targetKind, c.targetId, eventId, JSON.stringify(detail)]);
  return eventId;
}

export interface AuditEntry { auditId: string; at: string; actor: string; action: string; targetKind: string; targetId: string; eventId: string; detail: Record<string, unknown> }
export const toAuditEntry = (r: Record<string, unknown>): AuditEntry => ({
  auditId: String(r.audit_id), at: iso(r.at), actor: String(r.actor), action: String(r.action), targetKind: String(r.target_kind), targetId: String(r.target_id),
  eventId: String(r.event_id), detail: (r.detail as Record<string, unknown>) ?? {},
});

/** Serialise concurrent admin mutations of one tenant (guards like "last admin" are checked under this lock). */
export const lockTenantAdmin = (tx: SqlExecutor, tenantId: string) => tx.query(`SELECT pg_advisory_xact_lock(hashtext('msn-admin:' || $1))`, [tenantId]);
