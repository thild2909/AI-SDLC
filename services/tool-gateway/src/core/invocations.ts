/**
 * Invocation audit + idempotency (tools.invocations, RLS). An Invoke carrying an idempotency key first CLAIMS the key
 * (status 'pending', fencing token), executes, then COMPLETES the row with the full envelope. After a crash the
 * caller uses Reconcile(idempotency_key) to read the recorded envelope instead of re-executing a side effect.
 */
import type { Db } from '../db/pg.js';
import { isUniqueViolation } from '../db/pg.js';
import type { ErrorCode } from './errors.js';
import type { GatewayEnvelope, SideEffectClass, ToolAttempt, TrustLevel } from './types.js';

export interface InvocationRecord {
  invocationId: string;
  tenantId: string;
  projectId?: string;
  sessionId?: string;
  taskId?: string;
  agentRunId?: string;
  toolId: string;
  capability: string;
  backend?: string;
  sideEffectClass: SideEffectClass;
  inputHash: string;
  ok: boolean;
  errorCode?: ErrorCode;
  trust: TrustLevel;
  attempts: ToolAttempt[];
  elapsedMs: number;
  itemCount: number;
  outputRef?: string;
  policyDecisionId?: string;
  idempotencyKey?: string;
  fencingToken: number;
  status: 'pending' | 'completed';
  envelope?: GatewayEnvelope;
  createdAt: string;
}

export type ClaimResult =
  | { kind: 'claimed'; record: InvocationRecord }
  | { kind: 'exists'; record: InvocationRecord };

export interface InvocationStore {
  /** Audit-only record (no idempotency key) or completion of a non-claimed call. */
  record(r: InvocationRecord): Promise<void>;
  /** Insert a pending claim for (tenant, idempotency key); returns the existing row on conflict. */
  claim(r: InvocationRecord): Promise<ClaimResult>;
  /** Take over a pending claim with a strictly higher fencing token (new lease holder after a crash). */
  takeOver(tenantId: string, idempotencyKey: string, fromToken: number, toToken: number, invocationId: string): Promise<boolean>;
  /** Complete a claimed row; only succeeds while the row still carries our fencing token. */
  complete(r: InvocationRecord): Promise<boolean>;
  /** Drop a pending claim (the call provably had no effect) so the key can be retried. */
  releaseClaim(tenantId: string, idempotencyKey: string, fencingToken: number): Promise<boolean>;
  findByKey(tenantId: string, idempotencyKey: string): Promise<InvocationRecord | undefined>;
  list(tenantId: string, q?: { taskId?: string; toolId?: string; limit?: number }): Promise<InvocationRecord[]>;
}

export class InMemoryInvocationStore implements InvocationStore {
  readonly rows: InvocationRecord[] = [];
  async record(r: InvocationRecord) { this.rows.push(structuredClone(r)); }
  async claim(r: InvocationRecord): Promise<ClaimResult> {
    const existing = r.idempotencyKey ? await this.findByKey(r.tenantId, r.idempotencyKey) : undefined;
    if (existing) return { kind: 'exists', record: existing };
    this.rows.push(structuredClone(r));
    return { kind: 'claimed', record: structuredClone(r) };
  }
  async takeOver(tenantId: string, key: string, fromToken: number, toToken: number, invocationId: string) {
    const row = this.rows.find((x) => x.tenantId === tenantId && x.idempotencyKey === key);
    if (!row || row.status !== 'pending' || row.fencingToken !== fromToken || toToken <= fromToken) return false;
    row.fencingToken = toToken;
    row.invocationId = invocationId;
    return true;
  }
  async complete(r: InvocationRecord) {
    const i = this.rows.findIndex((x) => x.tenantId === r.tenantId && x.idempotencyKey === r.idempotencyKey && x.fencingToken === r.fencingToken && x.status === 'pending');
    if (i < 0) return false;
    this.rows[i] = structuredClone({ ...r, status: 'completed' });
    return true;
  }
  async releaseClaim(tenantId: string, key: string, token: number) {
    const i = this.rows.findIndex((x) => x.tenantId === tenantId && x.idempotencyKey === key && x.fencingToken === token && x.status === 'pending');
    if (i < 0) return false;
    this.rows.splice(i, 1);
    return true;
  }
  async findByKey(tenantId: string, key: string) {
    const r = this.rows.find((x) => x.tenantId === tenantId && x.idempotencyKey === key);
    return r ? structuredClone(r) : undefined;
  }
  async list(tenantId: string, q: { taskId?: string; toolId?: string; limit?: number } = {}) {
    return this.rows.filter((r) => r.tenantId === tenantId && (!q.taskId || r.taskId === q.taskId) && (!q.toolId || r.toolId === q.toolId))
      .slice(-(q.limit ?? 1000)).map((r) => structuredClone(r));
  }
}

interface Row {
  invocation_id: string; tenant_id: string; project_id: string | null; session_id: string | null; task_id: string | null; agent_run_id: string | null;
  tool_id: string; capability: string; backend: string | null; side_effect_class: string; input_hash: string; ok: boolean; error_code: string | null;
  trust: string; attempts: ToolAttempt[] | string; elapsed_ms: number; item_count: number; output_ref: string | null; policy_decision_id: string | null;
  idempotency_key: string | null; fencing_token: string | number; status: string; envelope: GatewayEnvelope | string | null; created_at: Date | string;
}

const fromRow = (x: Row): InvocationRecord => {
  const o: InvocationRecord = {
    invocationId: x.invocation_id, tenantId: x.tenant_id, toolId: x.tool_id, capability: x.capability, sideEffectClass: x.side_effect_class as SideEffectClass,
    inputHash: x.input_hash, ok: x.ok, trust: x.trust as TrustLevel, attempts: typeof x.attempts === 'string' ? JSON.parse(x.attempts) : x.attempts,
    elapsedMs: Number(x.elapsed_ms), itemCount: Number(x.item_count), fencingToken: Number(x.fencing_token), status: x.status as InvocationRecord['status'],
    createdAt: new Date(x.created_at).toISOString(),
  };
  if (x.project_id) o.projectId = x.project_id;
  if (x.session_id) o.sessionId = x.session_id;
  if (x.task_id) o.taskId = x.task_id;
  if (x.agent_run_id) o.agentRunId = x.agent_run_id;
  if (x.backend) o.backend = x.backend;
  if (x.error_code) o.errorCode = x.error_code as ErrorCode;
  if (x.output_ref) o.outputRef = x.output_ref;
  if (x.policy_decision_id) o.policyDecisionId = x.policy_decision_id;
  if (x.idempotency_key) o.idempotencyKey = x.idempotency_key;
  if (x.envelope) o.envelope = typeof x.envelope === 'string' ? JSON.parse(x.envelope) : x.envelope;
  return o;
};

const COLS = `invocation_id, tenant_id, project_id, session_id, task_id, agent_run_id, tool_id, capability, backend, side_effect_class, input_hash, ok,
  error_code, trust, attempts, elapsed_ms, item_count, output_ref, policy_decision_id, idempotency_key, fencing_token, status, envelope, created_at, completed_at`;
const params = (r: InvocationRecord) => [
  r.invocationId, r.tenantId, r.projectId ?? null, r.sessionId ?? null, r.taskId ?? null, r.agentRunId ?? null, r.toolId, r.capability, r.backend ?? null,
  r.sideEffectClass, r.inputHash, r.ok, r.errorCode ?? null, r.trust, JSON.stringify(r.attempts), Math.round(r.elapsedMs), r.itemCount, r.outputRef ?? null,
  r.policyDecisionId ?? null, r.idempotencyKey ?? null, r.fencingToken, r.status, r.envelope ? JSON.stringify(r.envelope) : null, r.createdAt,
  r.status === 'completed' ? new Date().toISOString() : null,
];
const VALUES = '($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$19,$20,$21,$22,$23::jsonb,$24,$25)';

export class PgInvocationStore implements InvocationStore {
  constructor(private readonly db: Db) {}

  async record(r: InvocationRecord) {
    await this.db.withTenant(r.tenantId, (tx) => tx.query(`INSERT INTO tools.invocations (${COLS}) VALUES ${VALUES}`, params(r)));
  }

  async claim(r: InvocationRecord): Promise<ClaimResult> {
    try {
      await this.record({ ...r, status: 'pending' });
      return { kind: 'claimed', record: r };
    } catch (e) {
      if (!isUniqueViolation(e) || !r.idempotencyKey) throw e;
      const existing = await this.findByKey(r.tenantId, r.idempotencyKey);
      if (!existing) throw e;
      return { kind: 'exists', record: existing };
    }
  }

  async takeOver(tenantId: string, key: string, fromToken: number, toToken: number, invocationId: string) {
    if (toToken <= fromToken) return false;
    const r = await this.db.withTenant(tenantId, (tx) => tx.query(
      `UPDATE tools.invocations SET fencing_token = $3, invocation_id = $4
        WHERE idempotency_key = $1 AND status = 'pending' AND fencing_token = $2`, [key, fromToken, toToken, invocationId]));
    return (r.rowCount ?? 0) > 0;
  }

  async complete(r: InvocationRecord) {
    const res = await this.db.withTenant(r.tenantId, (tx) => tx.query(
      `UPDATE tools.invocations SET backend = $3, ok = $4, error_code = $5, trust = $6, attempts = $7::jsonb, elapsed_ms = $8, item_count = $9,
              output_ref = $10, policy_decision_id = $11, envelope = $12::jsonb, status = 'completed', completed_at = now()
        WHERE idempotency_key = $1 AND fencing_token = $2 AND status = 'pending'`,
      [r.idempotencyKey, r.fencingToken, r.backend ?? null, r.ok, r.errorCode ?? null, r.trust, JSON.stringify(r.attempts), Math.round(r.elapsedMs),
        r.itemCount, r.outputRef ?? null, r.policyDecisionId ?? null, r.envelope ? JSON.stringify(r.envelope) : null]));
    return (res.rowCount ?? 0) > 0;
  }

  async releaseClaim(tenantId: string, key: string, token: number) {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query(
      "DELETE FROM tools.invocations WHERE idempotency_key = $1 AND fencing_token = $2 AND status = 'pending'", [key, token]));
    return (r.rowCount ?? 0) > 0;
  }

  async findByKey(tenantId: string, key: string) {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<Row>('SELECT * FROM tools.invocations WHERE idempotency_key = $1', [key]));
    return r.rows[0] ? fromRow(r.rows[0]) : undefined;
  }

  async list(tenantId: string, q: { taskId?: string; toolId?: string; limit?: number } = {}) {
    const where: string[] = [];
    const ps: unknown[] = [];
    if (q.taskId) { ps.push(q.taskId); where.push(`task_id = $${ps.length}`); }
    if (q.toolId) { ps.push(q.toolId); where.push(`tool_id = $${ps.length}`); }
    ps.push(q.limit ?? 1000);
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<Row>(
      `SELECT * FROM tools.invocations ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, invocation_id LIMIT $${ps.length}`, ps));
    return r.rows.map(fromRow);
  }
}
