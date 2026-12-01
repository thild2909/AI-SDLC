/**
 * Usage & cost analytics over the Model Gateway usage ledger (`llm.usage`, migration 0021), joined with the platform's
 * task verification status (`work.tasks.verification_status`) for COST PER VERIFIED TASK (docs/09 §9 KPI 6).
 *
 * Aggregation happens in SQL under RLS (tenant transaction); `usageReport` derives ratios (error rates, shares, cache
 * hit rate, cost per verified task) as pure, unit-tested math. Attribution falls back to the task's project / role
 * when the caller did not send `x-msn-project-id` / `x-msn-agent-role`.
 */
import type { Db, SqlExecutor } from '../db/db.js';

export interface GroupAgg { key: string; calls: number; errors: number; costUsd: number; tokens: number; p50Ms?: number | null; p90Ms?: number | null; cacheHits?: number }
export interface DailyAgg { date: string; calls: number; errors: number; rateLimited: number; costUsd: number; p50Ms: number | null; p90Ms: number | null }
export interface TaskAgg { tasksWithUsage: number; verifiedTasks: number; failedTasks: number; taskSpendUsd: number; verifiedTaskSpendUsd: number; unattributedSpendUsd: number }
export interface UsageAggregates {
  totals: { calls: number; errors: number; rateLimited: number; budgetExceeded: number; costUsd: number; tokensIn: number; tokensOut: number; cacheReadTokens: number; cacheHits: number; p50Ms: number | null; p90Ms: number | null };
  byModel: GroupAgg[]; byAgent: GroupAgg[]; byProject: GroupAgg[]; byDeployment: GroupAgg[];
  errorClasses: Array<{ key: string; count: number }>;
  daily: DailyAgg[];
  tasks: TaskAgg;
}
export interface UsageRepo { aggregates(tenantId: string, sinceIso: string, projectId?: string): Promise<UsageAggregates> }

const round = (v: number, d = 6) => Math.round(v * 10 ** d) / 10 ** d;
export const ratio = (n: number, d: number): number | null => (d > 0 ? round(n / d, 4) : null);

/** Linear-interpolated percentile (= Postgres percentile_cont); exported for tests and client-side series. */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const xs = [...values].sort((a, b) => a - b);
  const k = (xs.length - 1) * p; const lo = Math.floor(k); const hi = Math.ceil(k);
  return lo === hi ? xs[lo]! : xs[lo]! + (xs[hi]! - xs[lo]!) * (k - lo);
}

export interface UsageReport {
  window: { days: number; since: string; projectId: string | null };
  totals: UsageAggregates['totals'] & { errorRate: number | null; cacheHitRate: number | null; rateLimitRate: number | null };
  costPerVerifiedTaskUsd: number | null;
  avgVerifiedTaskCostUsd: number | null;
  tasks: TaskAgg & { verificationYield: number | null };
  byModel: Array<GroupAgg & { share: number; errorRate: number | null }>;
  byAgent: Array<GroupAgg & { share: number; errorRate: number | null }>;
  byProject: Array<GroupAgg & { share: number; errorRate: number | null }>;
  byDeployment: Array<GroupAgg & { share: number; errorRate: number | null }>;
  errorClasses: Array<{ key: string; count: number; share: number }>;
  daily: DailyAgg[];
}

/** Derived metrics. Cost per verified task = all task-attributed spend (incl. failed attempts) / verified tasks. */
export function usageReport(a: UsageAggregates, window: UsageReport['window']): UsageReport {
  const spend = a.totals.costUsd;
  const withShare = (rows: GroupAgg[]) => rows.map((r) => ({ ...r, costUsd: round(r.costUsd), share: spend > 0 ? round(r.costUsd / spend, 4) : 0, errorRate: ratio(r.errors, r.calls) }))
    .sort((x, y) => y.costUsd - x.costUsd || y.calls - x.calls || x.key.localeCompare(y.key));
  const errTotal = a.errorClasses.reduce((s, e) => s + e.count, 0);
  return {
    window,
    totals: { ...a.totals, costUsd: round(spend), errorRate: ratio(a.totals.errors, a.totals.calls), cacheHitRate: ratio(a.totals.cacheHits, a.totals.calls), rateLimitRate: ratio(a.totals.rateLimited, a.totals.calls) },
    costPerVerifiedTaskUsd: a.tasks.verifiedTasks ? round(a.tasks.taskSpendUsd / a.tasks.verifiedTasks) : null,
    avgVerifiedTaskCostUsd: a.tasks.verifiedTasks ? round(a.tasks.verifiedTaskSpendUsd / a.tasks.verifiedTasks) : null,
    tasks: { ...a.tasks, taskSpendUsd: round(a.tasks.taskSpendUsd), verifiedTaskSpendUsd: round(a.tasks.verifiedTaskSpendUsd), unattributedSpendUsd: round(a.tasks.unattributedSpendUsd), verificationYield: ratio(a.tasks.verifiedTasks, a.tasks.tasksWithUsage) },
    byModel: withShare(a.byModel), byAgent: withShare(a.byAgent), byProject: withShare(a.byProject), byDeployment: withShare(a.byDeployment),
    errorClasses: [...a.errorClasses].sort((x, y) => y.count - x.count || x.key.localeCompare(y.key)).map((e) => ({ ...e, share: errTotal ? round(e.count / errTotal, 4) : 0 })),
    daily: [...a.daily].sort((x, y) => x.date.localeCompare(y.date)),
  };
}

// ------------------------------------------------------------------ Postgres
const BASE = `WITH u AS (
  SELECT u.*, COALESCE(u.project_id, w.project_id) AS proj, COALESCE(u.agent_role, t.role) AS arole,
         COALESCE(u.logical_model, u.deployment, u.requested_model) AS model, t.verification_status
    FROM llm.usage u
    LEFT JOIN work.tasks t ON t.task_id = u.task_id
    LEFT JOIN work.work_items w ON w.work_item_id = t.work_item_id
   WHERE u.created_at >= $1::timestamptz AND ($2::text IS NULL OR COALESCE(u.project_id, w.project_id) = $2::text))`;
const P = `percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE status = 'ok') AS p50,
           percentile_cont(0.9) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE status = 'ok') AS p90`;
const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const optNum = (v: unknown) => (v === null || v === undefined ? null : round(Number(v), 2));
type Row = Record<string, unknown>;

export class PgUsageRepo implements UsageRepo {
  constructor(private readonly db: Db) {}
  private async group(tx: SqlExecutor, params: unknown[], expr: string, latency: boolean): Promise<GroupAgg[]> {
    const r = await tx.query<Row>(`${BASE} SELECT COALESCE(${expr}, '(unattributed)') AS key, count(*) AS calls, count(*) FILTER (WHERE status <> 'ok') AS errors,
      sum(cost_usd) AS cost, sum(tokens_in + tokens_out + cache_read_tokens + cache_write_tokens) AS tokens, count(*) FILTER (WHERE cache_hit) AS cache_hits
      ${latency ? `, ${P}` : ''} FROM u GROUP BY 1`, params);
    return r.rows.map((x) => ({ key: String(x.key), calls: num(x.calls), errors: num(x.errors), costUsd: num(x.cost), tokens: num(x.tokens), cacheHits: num(x.cache_hits),
      ...(latency ? { p50Ms: optNum(x.p50), p90Ms: optNum(x.p90) } : {}) }));
  }
  aggregates(tenantId: string, sinceIso: string, projectId?: string): Promise<UsageAggregates> {
    const params = [sinceIso, projectId ?? null];
    return this.db.withTenant(tenantId, async (tx) => {
      const t = (await tx.query<Row>(`${BASE} SELECT count(*) AS calls, count(*) FILTER (WHERE status <> 'ok') AS errors,
        count(*) FILTER (WHERE status = 'rate_limited') AS rate_limited, count(*) FILTER (WHERE status = 'budget_exceeded') AS budget_exceeded,
        sum(cost_usd) AS cost, sum(tokens_in) AS tin, sum(tokens_out) AS tout, sum(cache_read_tokens) AS cread, count(*) FILTER (WHERE cache_hit) AS cache_hits, ${P} FROM u`, params)).rows[0] ?? {};
      const errorClasses = (await tx.query<Row>(`${BASE} SELECT error_class AS key, count(*) AS n FROM u WHERE error_class IS NOT NULL GROUP BY 1`, params)).rows
        .map((x) => ({ key: String(x.key), count: num(x.n) }));
      const daily = (await tx.query<Row>(`${BASE} SELECT to_char(date_trunc('day', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS d, count(*) AS calls,
        count(*) FILTER (WHERE status <> 'ok') AS errors, count(*) FILTER (WHERE status = 'rate_limited') AS rl, sum(cost_usd) AS cost, ${P} FROM u GROUP BY 1 ORDER BY 1`, params)).rows
        .map((x) => ({ date: String(x.d), calls: num(x.calls), errors: num(x.errors), rateLimited: num(x.rl), costUsd: round(num(x.cost)), p50Ms: optNum(x.p50), p90Ms: optNum(x.p90) }));
      const k = (await tx.query<Row>(`${BASE}, per_task AS (SELECT task_id, max(verification_status) AS vs, sum(cost_usd) AS c FROM u WHERE task_id IS NOT NULL GROUP BY task_id)
        SELECT count(*) AS tasks, count(*) FILTER (WHERE vs = 'verified') AS verified, count(*) FILTER (WHERE vs = 'failed') AS failed,
               COALESCE(sum(c), 0) AS spend, COALESCE(sum(c) FILTER (WHERE vs = 'verified'), 0) AS vspend,
               (SELECT COALESCE(sum(cost_usd), 0) FROM u WHERE task_id IS NULL) AS unattributed FROM per_task`, params)).rows[0] ?? {};
      return {
        totals: { calls: num(t.calls), errors: num(t.errors), rateLimited: num(t.rate_limited), budgetExceeded: num(t.budget_exceeded), costUsd: num(t.cost), tokensIn: num(t.tin), tokensOut: num(t.tout),
          cacheReadTokens: num(t.cread), cacheHits: num(t.cache_hits), p50Ms: optNum(t.p50), p90Ms: optNum(t.p90) },
        byModel: await this.group(tx, params, 'model', true), byAgent: await this.group(tx, params, 'arole', true),
        byProject: await this.group(tx, params, 'proj', false), byDeployment: await this.group(tx, params, 'deployment', true),
        errorClasses, daily,
        tasks: { tasksWithUsage: num(k.tasks), verifiedTasks: num(k.verified), failedTasks: num(k.failed), taskSpendUsd: num(k.spend), verifiedTaskSpendUsd: num(k.vspend), unattributedSpendUsd: num(k.unattributed) },
      };
    });
  }
}
