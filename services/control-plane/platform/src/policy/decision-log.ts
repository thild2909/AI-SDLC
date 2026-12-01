/** Append-only decision log (policy.decisions, RLS); every decision also emits `policy.decided` in the same transaction. */
import type { Db } from '../db/db.js';
import type { PolicyDecision, PolicyPhase, PolicyVerdict } from '../common/contracts.js';
import { iso } from '../common/util.js';
import type { EventSink } from '../events/sink.js';

export interface DecisionQuery { sessionId?: string; phase?: PolicyPhase; verdict?: PolicyVerdict; limit?: number }
export interface DecisionLog {
  record(d: PolicyDecision): Promise<void>;
  get(tenantId: string, decisionId: string): Promise<PolicyDecision | undefined>;
  list(tenantId: string, q?: DecisionQuery): Promise<PolicyDecision[]>;
}

export class InMemoryDecisionLog implements DecisionLog {
  rows: PolicyDecision[] = [];
  async record(d: PolicyDecision) {
    if (this.rows.some((r) => r.decisionId === d.decisionId)) throw new Error(`decision ${d.decisionId} already recorded (append-only)`);
    this.rows.push(structuredClone(d));
  }
  async get(t: string, id: string) { const r = this.rows.find((x) => x.tenantId === t && x.decisionId === id); return r ? structuredClone(r) : undefined; }
  async list(t: string, q: DecisionQuery = {}) {
    return this.rows.filter((r) => r.tenantId === t && (!q.sessionId || r.sessionId === q.sessionId) && (!q.phase || r.phase === q.phase) && (!q.verdict || r.verdict === q.verdict)).slice(-(q.limit ?? 1000)).map((r) => structuredClone(r));
  }
}

type Row = Record<string, unknown>;
function fromRow(r: Row): PolicyDecision {
  const d: PolicyDecision = {
    decisionId: String(r.decision_id), tenantId: String(r.tenant_id), phase: r.phase as PolicyPhase, actor: String(r.actor), resource: String(r.resource), action: String(r.action),
    verdict: r.verdict as PolicyVerdict, decidedBy: r.decided_by as PolicyDecision['decidedBy'], decidingPolicies: (r.deciding_policies as string[]) ?? [],
    policyBundleVersion: String(r.policy_bundle_version), reason: String(r.reason ?? ''), labels: (r.labels as string[]) ?? [], riskScore: Number(r.risk_score ?? 0), createdAt: iso(r.created_at),
  };
  if (r.session_id) d.sessionId = String(r.session_id);
  if (r.transformed !== null && r.transformed !== undefined) d.transformed = r.transformed;
  return d;
}

export class PgDecisionLog implements DecisionLog {
  constructor(private readonly db: Db, private readonly events: EventSink) {}
  async record(d: PolicyDecision) {
    await this.db.withTenant(d.tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO policy.decisions (decision_id, tenant_id, session_id, phase, actor, resource, action, verdict, decided_by, deciding_policies, policy_bundle_version, reason, labels, risk_score, transformed, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16)`,
        [d.decisionId, d.tenantId, d.sessionId ?? null, d.phase, d.actor, d.resource, d.action, d.verdict, d.decidedBy, d.decidingPolicies, d.policyBundleVersion, d.reason, d.labels, d.riskScore,
          d.transformed === undefined ? null : JSON.stringify(d.transformed), d.createdAt]);
      // the decision event never carries transformed content (it may be large); the row keeps it
      await this.events.emit({
        eventType: 'policy.decided', tenantId: d.tenantId, actor: d.actor, ...(d.sessionId ? { executionId: d.sessionId } : {}),
        payload: { decisionId: d.decisionId, phase: d.phase, verdict: d.verdict, decidedBy: d.decidedBy, decidingPolicies: d.decidingPolicies, resource: d.resource, action: d.action, labels: d.labels, riskScore: d.riskScore, bundle: d.policyBundleVersion },
        idempotencyKey: `policy.decided:${d.decisionId}`,
      }, { tenantId: d.tenantId, tx });
    });
  }
  async get(tenantId: string, id: string) {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<Row>('SELECT * FROM policy.decisions WHERE decision_id = $1', [id]));
    return r.rows[0] ? fromRow(r.rows[0]) : undefined;
  }
  async list(tenantId: string, q: DecisionQuery = {}) {
    const where: string[] = []; const params: unknown[] = [];
    if (q.sessionId) { params.push(q.sessionId); where.push(`session_id = $${params.length}`); }
    if (q.phase) { params.push(q.phase); where.push(`phase = $${params.length}`); }
    if (q.verdict) { params.push(q.verdict); where.push(`verdict = $${params.length}`); }
    params.push(Math.min(q.limit ?? 1000, 5000));
    const sql = `SELECT * FROM (SELECT * FROM policy.decisions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, decision_id DESC LIMIT $${params.length}) s ORDER BY created_at, decision_id`;
    return (await this.db.withTenant(tenantId, (tx) => tx.query<Row>(sql, params))).rows.map(fromRow);
  }
}
