/**
 * Per-session policy state (labels, counters, risk score) and HELD state updates: updates produced by an ASK are
 * kept aside until the ASK is approved; a rejected ASK leaves no trace (docs/03 §8.1).
 */
import type { Db } from '../db/db.js';
import type { SessionState, StateUpdate } from './types.js';

export const emptyState = (): SessionState => ({ labels: [], counters: {}, riskScore: 0 });

export function applyStateUpdates(state: SessionState, updates: readonly StateUpdate[]): SessionState {
  const labels = new Set(state.labels);
  const counters = { ...state.counters };
  let riskScore = state.riskScore;
  for (const u of updates) {
    switch (u.op) {
      case 'addLabel': labels.add(u.label); break;
      case 'removeLabel': labels.delete(u.label); break;
      case 'incr': counters[u.counter] = (counters[u.counter] ?? 0) + u.by; break;
      case 'risk': riskScore = Math.max(0, riskScore + u.delta); break;
    }
  }
  return { labels: [...labels].sort(), counters, riskScore };
}

export interface HeldUpdates { decisionId: string; tenantId: string; sessionId: string; updates: StateUpdate[] }

export interface PolicyStateStore {
  get(tenantId: string, sessionId: string): Promise<SessionState>;
  apply(tenantId: string, sessionId: string, updates: readonly StateUpdate[]): Promise<SessionState>;
  hold(held: HeldUpdates): Promise<void>;
  takeHeld(tenantId: string, decisionId: string): Promise<HeldUpdates | undefined>;
}

export class InMemoryPolicyStateStore implements PolicyStateStore {
  private states = new Map<string, SessionState>();
  private held = new Map<string, HeldUpdates>();
  private key = (t: string, s: string) => `${t}\u0000${s}`;
  async get(t: string, s: string) { const x = this.states.get(this.key(t, s)); return x ? structuredClone(x) : emptyState(); }
  async apply(t: string, s: string, updates: readonly StateUpdate[]) { const next = applyStateUpdates(await this.get(t, s), updates); this.states.set(this.key(t, s), next); return structuredClone(next); }
  async hold(h: HeldUpdates) { this.held.set(this.key(h.tenantId, h.decisionId), structuredClone(h)); }
  async takeHeld(t: string, d: string) { const k = this.key(t, d); const h = this.held.get(k); this.held.delete(k); return h; }
}

interface StateRow { labels: string[]; counters: Record<string, number> | string; risk_score: string | number }
const rowToState = (r: StateRow): SessionState => ({ labels: [...(r.labels ?? [])].sort(), counters: typeof r.counters === 'string' ? JSON.parse(r.counters) : (r.counters ?? {}), riskScore: Number(r.risk_score ?? 0) });

export class PgPolicyStateStore implements PolicyStateStore {
  constructor(private readonly db: Db) {}
  get(tenantId: string, sessionId: string) {
    return this.db.withTenant(tenantId, async (tx) => {
      const r = await tx.query<StateRow>('SELECT labels, counters, risk_score FROM policy.session_state WHERE session_id = $1', [sessionId]);
      return r.rows[0] ? rowToState(r.rows[0]) : emptyState();
    });
  }
  apply(tenantId: string, sessionId: string, updates: readonly StateUpdate[]) {
    return this.db.withTenant(tenantId, async (tx) => {
      await tx.query('INSERT INTO policy.session_state (tenant_id, session_id) VALUES ($1, $2) ON CONFLICT (tenant_id, session_id) DO NOTHING', [tenantId, sessionId]);
      const r = await tx.query<StateRow>('SELECT labels, counters, risk_score FROM policy.session_state WHERE session_id = $1 FOR UPDATE', [sessionId]);
      const next = applyStateUpdates(rowToState(r.rows[0]!), updates);
      await tx.query('UPDATE policy.session_state SET labels = $2, counters = $3::jsonb, risk_score = $4, updated_at = now() WHERE session_id = $1', [sessionId, next.labels, JSON.stringify(next.counters), next.riskScore]);
      return next;
    });
  }
  async hold(h: HeldUpdates) {
    await this.db.withTenant(h.tenantId, (tx) => tx.query(
      `INSERT INTO policy.held_state_updates (decision_id, tenant_id, session_id, updates) VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT (decision_id) DO UPDATE SET updates = EXCLUDED.updates`,
      [h.decisionId, h.tenantId, h.sessionId, JSON.stringify(h.updates)]));
  }
  takeHeld(tenantId: string, decisionId: string) {
    return this.db.withTenant(tenantId, async (tx) => {
      const r = await tx.query<{ decision_id: string; session_id: string; updates: StateUpdate[] | string }>('DELETE FROM policy.held_state_updates WHERE decision_id = $1 RETURNING decision_id, session_id, updates', [decisionId]);
      const row = r.rows[0];
      return row ? { decisionId: row.decision_id, tenantId, sessionId: row.session_id, updates: typeof row.updates === 'string' ? JSON.parse(row.updates) : row.updates } : undefined;
    });
  }
}
