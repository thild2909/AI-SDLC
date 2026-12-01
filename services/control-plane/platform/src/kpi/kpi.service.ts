/**
 * The 8 KPIs of docs/09 §9 (+ pass@1, evidence completeness) from stored data. Task Completion Rate (agent-claimed)
 * and Verified Success Rate (independently verified: completed + verified + passing gate summary) are ALWAYS reported side by side.
 */
import type { Db } from '../db/db.js';
import { InterventionReason, InterventionType } from '../common/contracts.js';
import { systemClock, type Clock } from '../common/util.js';

export interface KpiValues {
  taskCompletionRate: number | null; verifiedSuccessRate: number | null; humanInterventionRate: number | null;
  interventionsByReason: Record<string, number>; interventionsByType: Record<string, number>;
  recoverySuccessRate: number | null; regressionRate: number | null; costPerVerifiedTaskUsd: number | null;
  timeToVerifiedP50Min: number | null; timeToVerifiedP90Min: number | null; entropyWarningsPerTask: number | null; entropyBlockingPerTask: number | null;
  passAt1: number | null; passHat3: number | null; evidenceCompleteness: number | null; tasks: number; claimedTasks: number; verifiedTasks: number;
}
export interface KpiSeriesPoint { date: string; taskCompletionRate: number | null; verifiedSuccessRate: number | null; costPerVerifiedTaskUsd: number | null; entropyWarningsPerTask: number | null; entropyBlocking: number }
export interface KpiReport { scope: string; window: { from: string; to: string }; kpis: KpiValues; series: KpiSeriesPoint[]; baseline: null }

const NON_RECOVERABLE = new Set(['POLICY', 'SPEC', 'BUDGET', 'UNKNOWN']);
export const ratio = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 10_000) / 10_000 : null);
export const percentile = (xs: number[], p: number) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 100) / 100; };
const ts = (v: unknown) => (v instanceof Date ? v : new Date(String(v))).getTime();
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : typeof v === 'string' ? (JSON.parse(v) as unknown[]) : []);
const CLAIMED = new Set(['verifying', 'needs_fix', 'completed']);

export function emptyKpis(): KpiValues {
  return { taskCompletionRate: null, verifiedSuccessRate: null, humanInterventionRate: null, interventionsByReason: {}, interventionsByType: {}, recoverySuccessRate: null, regressionRate: null, costPerVerifiedTaskUsd: null,
    timeToVerifiedP50Min: null, timeToVerifiedP90Min: null, entropyWarningsPerTask: null, entropyBlockingPerTask: null, passAt1: null, passHat3: null, evidenceCompleteness: null, tasks: 0, claimedTasks: 0, verifiedTasks: 0 };
}

export class KpiService {
  constructor(private readonly db: Db, private readonly clock: Clock = systemClock) {}

  /** scope: `tenant` | `project:<id>` | `work_item:<id>`; window defaults to the last 30 days. */
  async report(tenantId: string, scope = 'tenant', window: { from?: string; to?: string } = {}): Promise<KpiReport> {
    const to = window.to ?? this.clock.now().toISOString();
    const from = window.from ?? new Date(ts(to) - 30 * 86_400_000).toISOString();
    const [kind, id] = scope.includes(':') ? (scope.split(':', 2) as [string, string]) : [scope, undefined];
    return this.db.withTenant(tenantId, async (tx) => {
      const filter = kind === 'project' ? 'AND wi.project_id = $3' : kind === 'work_item' ? 'AND t.work_item_id = $3' : '';
      const params = [from, to, ...(id ? [id] : [])];
      const tasks = (await tx.query<{ task_id: string; status: string; verification_status: string; attempt: number; updated_at: Date; gate_summary: unknown }>(
        `SELECT t.task_id, t.status, t.verification_status, t.attempt, t.updated_at, t.gate_summary FROM work.tasks t JOIN work.work_items wi ON wi.work_item_id = t.work_item_id
          WHERE t.node_kind = 'agent' AND t.updated_at >= $1 AND t.updated_at <= $2 ${filter}`, params)).rows;
      const ids = tasks.map((t) => t.task_id);
      if (!ids.length) return { scope, window: { from, to }, kpis: emptyKpis(), series: [], baseline: null };
      const runs = (await tx.query<{ task_id: string; status: string; usd: string | number; started_at: Date }>('SELECT task_id, status, usd, started_at FROM exec.agent_runs WHERE task_id = ANY($1)', [ids])).rows;
      const attrs = (await tx.query<{ class: string; outcome: string | null }>('SELECT class, outcome FROM exec.failure_attributions WHERE task_id = ANY($1)', [ids])).rows;
      const entropy = (await tx.query<{ task_id: string; blocking: unknown; warnings: unknown; created_at: Date }>('SELECT task_id, blocking, warnings, created_at FROM exec.entropy_reports WHERE task_id = ANY($1)', [ids])).rows;
      const ivs = (await tx.query<{ type: string; reason_code: string }>('SELECT type, reason_code FROM exec.interventions WHERE task_id = ANY($1)', [ids])).rows;
      const transitions = (await tx.query<{ task_id: string; payload: unknown; occurred_at: Date }>(`SELECT task_id, payload, occurred_at FROM events.event_log WHERE event_type = 'task.state_changed' AND task_id = ANY($1) ORDER BY seq`, [ids])).rows;
      const rolledBack = Number((await tx.query<{ n: number }>(`SELECT count(DISTINCT t.task_id)::int AS n FROM work.tasks t JOIN work.work_items wi ON wi.work_item_id = t.work_item_id WHERE t.task_id = ANY($1) AND t.status = 'completed' AND wi.status = 'rolled_back'`, [ids])).rows[0]?.n ?? 0);
      const bundlesVerified = (await tx.query<{ task_id: string }>(`SELECT DISTINCT g.task_id FROM evidence.gate_results g WHERE g.task_id = ANY($1) AND g.status IN ('passed','waived')`, [ids])).rows.map((r) => r.task_id);

      // claimed = the agent claimed completion (task reached verifying at least once), whether or not it verified
      const claimed = new Set<string>();
      const readyAt = new Map<string, number>(); const durations: number[] = [];
      for (const tr of transitions) {
        const p = (typeof tr.payload === 'string' ? JSON.parse(tr.payload) : tr.payload) as { to?: string };
        if (p.to && CLAIMED.has(p.to)) claimed.add(tr.task_id);
        if (p.to === 'ready' && !readyAt.has(tr.task_id)) readyAt.set(tr.task_id, ts(tr.occurred_at));
        if (p.to === 'completed' && readyAt.has(tr.task_id)) durations.push((ts(tr.occurred_at) - readyAt.get(tr.task_id)!) / 60_000);
      }
      for (const r of runs) if (r.status === 'ready_for_verification' || r.status === 'verified_candidate') claimed.add(r.task_id);
      const verified = tasks.filter((t) => t.status === 'completed' && t.verification_status === 'verified' && !!t.gate_summary);
      const usd = runs.reduce((s, r) => s + Number(r.usd), 0);
      const recoverable = attrs.filter((a) => !NON_RECOVERABLE.has(a.class) && a.outcome);
      const byReason: Record<string, number> = Object.fromEntries(InterventionReason.options.map((r) => [r, 0]));
      const byType: Record<string, number> = Object.fromEntries(InterventionType.options.map((r) => [r, 0]));
      for (const iv of ivs) { byReason[iv.reason_code] = (byReason[iv.reason_code] ?? 0) + 1; byType[iv.type] = (byType[iv.type] ?? 0) + 1; }
      const warnings = entropy.reduce((s, e) => s + arr(e.warnings).length, 0);
      const blocking = entropy.reduce((s, e) => s + arr(e.blocking).length, 0);
      const withGates = new Set(bundlesVerified);
      const kpis: KpiValues = {
        taskCompletionRate: ratio(claimed.size, ids.length), verifiedSuccessRate: ratio(verified.length, ids.length),
        humanInterventionRate: ratio(ivs.length, ids.length), interventionsByReason: byReason, interventionsByType: byType,
        recoverySuccessRate: ratio(recoverable.filter((a) => a.outcome === 'recovered').length, recoverable.length),
        regressionRate: ratio(rolledBack, verified.length), costPerVerifiedTaskUsd: verified.length ? Math.round((usd / verified.length) * 1e6) / 1e6 : null,
        timeToVerifiedP50Min: percentile(durations, 50), timeToVerifiedP90Min: percentile(durations, 90),
        entropyWarningsPerTask: ratio(warnings, ids.length), entropyBlockingPerTask: ratio(blocking, ids.length),
        passAt1: ratio(verified.filter((t) => Number(t.attempt) === 0).length, ids.length), passHat3: null,
        evidenceCompleteness: ratio(verified.filter((t) => withGates.has(t.task_id)).length, verified.length),
        tasks: ids.length, claimedTasks: claimed.size, verifiedTasks: verified.length,
      };
      const days = new Map<string, { n: number; v: number; c: number; usd: number; w: number; b: number }>();
      const day = (v: unknown) => new Date(ts(v)).toISOString().slice(0, 10);
      const verifiedIds = new Set(verified.map((t) => t.task_id));
      for (const t of tasks) { const d = days.get(day(t.updated_at)) ?? { n: 0, v: 0, c: 0, usd: 0, w: 0, b: 0 }; d.n++; if (verifiedIds.has(t.task_id)) d.v++; if (claimed.has(t.task_id)) d.c++; days.set(day(t.updated_at), d); }
      for (const r of runs) { const d = days.get(day(r.started_at)); if (d) d.usd += Number(r.usd); }
      for (const e of entropy) { const d = days.get(day(e.created_at)); if (d) { d.w += arr(e.warnings).length; d.b += arr(e.blocking).length; } }
      const series = [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, d]) => ({ date, taskCompletionRate: ratio(d.c, d.n), verifiedSuccessRate: ratio(d.v, d.n), costPerVerifiedTaskUsd: d.v ? d.usd / d.v : null, entropyWarningsPerTask: ratio(d.w, d.n), entropyBlocking: d.b }));
      return { scope, window: { from, to }, kpis, series, baseline: null };
    });
  }
}
