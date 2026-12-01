/**
 * Hierarchical budgets — docs/03 §5.1 (AX8), §15.1: tenant → project → work_item → task → agent_run, with a reserve
 * (default 10%) for wrap-up. A charge is checked against EVERY ancestor: deny when exhausted / beyond the usable part
 * (wrap-up may use the reserve, never exceed the limit); ask at ≥ 80% of usable; worst verdict wins.
 */
import type { Db, SqlExecutor } from '../db/db.js';
import { PlatformError } from '../common/errors.js';
import { InMemoryTx, type TxContext } from '../common/tx.js';
import { newId, systemClock, type Clock } from '../common/util.js';
import { nullEventSink, type EventSink } from '../events/sink.js';

export const BUDGET_SCOPES = ['tenant', 'project', 'work_item', 'task', 'agent_run'] as const;
export type BudgetScopeKind = (typeof BUDGET_SCOPES)[number];
export interface BudgetScope { kind: BudgetScopeKind; id: string }
export type BudgetDimension = 'tokens' | 'usd' | 'wallClockSec' | 'toolCalls';
export const BUDGET_DIMENSIONS: readonly BudgetDimension[] = ['tokens', 'usd', 'wallClockSec', 'toolCalls'];
export type BudgetAmounts = Partial<Record<BudgetDimension, number>>;
export interface BudgetRecord { budgetId: string; tenantId: string; scope: BudgetScope; parent?: BudgetScope; limits: BudgetAmounts; reservePct: number; spent: Record<BudgetDimension, number>; updatedAt: string }

export type BudgetVerdict = 'ok' | 'ask' | 'deny';
export const ASK_THRESHOLD_PCT = 80;
export const THRESHOLDS_PCT = [50, 80, 100] as const;
export interface DimensionEvaluation { dimension: BudgetDimension; limit: number; usable: number; spent: number; projected: number; pctOfUsable: number; verdict: BudgetVerdict }
export interface ScopeEvaluation { scope: BudgetScope; budgetId: string; verdict: BudgetVerdict; dimensions: DimensionEvaluation[] }
export interface ChargeResult { verdict: BudgetVerdict; applied: boolean; evaluations: ScopeEvaluation[]; decisive?: { scope: BudgetScope; dimension: BudgetDimension; pctOfUsable: number } }

export interface BudgetStore {
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext): Promise<T>;
  insert(ctx: TxContext, rec: BudgetRecord): Promise<void>;
  get(ctx: TxContext, scope: BudgetScope, forUpdate?: boolean): Promise<BudgetRecord | null>;
  setSpent(ctx: TxContext, budgetId: string, spent: Record<BudgetDimension, number>, at: string): Promise<void>;
  /** Replace the limits (+ reserve) of a budget (operator budget control, src/harness-ops). */
  setLimits(ctx: TxContext, budgetId: string, limits: BudgetAmounts, reservePct: number, at: string): Promise<void>;
}

const rank: Record<BudgetVerdict, number> = { ok: 0, ask: 1, deny: 2 };
const level = (k: BudgetScopeKind) => BUDGET_SCOPES.indexOf(k);
const skey = (s: BudgetScope) => `${s.kind}:${s.id}`;

export function evaluateDimension(rec: BudgetRecord, dim: BudgetDimension, amount: number, wrapUp: boolean): DimensionEvaluation | null {
  const limit = rec.limits[dim];
  if (limit === undefined) return null;
  const usable = limit * (1 - rec.reservePct / 100);
  const spent = rec.spent[dim];
  const projected = spent + amount;
  const pctOfUsable = usable > 0 ? (projected / usable) * 100 : projected > 0 ? Infinity : 0;
  let verdict: BudgetVerdict;
  if (wrapUp) verdict = projected > limit ? 'deny' : 'ok';
  else if ((amount > 0 && spent >= usable) || projected > usable) verdict = 'deny';
  else if (pctOfUsable >= ASK_THRESHOLD_PCT) verdict = 'ask';
  else verdict = 'ok';
  return { dimension: dim, limit, usable, spent, projected, pctOfUsable, verdict };
}

export class BudgetManager {
  constructor(private readonly store: BudgetStore, private readonly events: EventSink = nullEventSink, private readonly clock: Clock = systemClock) {}

  define(tenantId: string, input: { scope: BudgetScope; parent?: BudgetScope; limits: BudgetAmounts; reservePct?: number }, outer?: TxContext): Promise<BudgetRecord> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const reservePct = input.reservePct ?? 10;
      const bad = (m: string) => new PlatformError('BAD_INPUT', m, 'BUDGET_INVALID');
      if (!(reservePct >= 0 && reservePct < 100)) throw bad('reservePct must be in [0,100)');
      for (const [k, v] of Object.entries(input.limits)) if (v !== undefined && !(v >= 0)) throw bad(`limit ${k} must be ≥ 0`);
      if (input.scope.kind === 'tenant' && (input.parent || input.scope.id !== tenantId)) throw bad('tenant budgets have no parent and id = tenant id');
      if (input.scope.kind !== 'tenant' && !input.parent) throw bad(`${input.scope.kind} budget needs a parent scope`);
      if (input.parent) {
        if (level(input.parent.kind) >= level(input.scope.kind)) throw bad(`parent ${input.parent.kind} must be above ${input.scope.kind}`);
        if (!(await this.store.get(ctx, input.parent))) throw new PlatformError('NOT_FOUND', `parent budget ${skey(input.parent)} not found`, 'BUDGET_INVALID');
      }
      const rec: BudgetRecord = { budgetId: newId('bud'), tenantId, scope: input.scope, limits: { ...input.limits }, reservePct, spent: { tokens: 0, usd: 0, wallClockSec: 0, toolCalls: 0 }, updatedAt: this.clock.now().toISOString(), ...(input.parent ? { parent: input.parent } : {}) };
      await this.store.insert(ctx, rec);
      return rec;
    }, outer);
  }

  get(tenantId: string, scope: BudgetScope, outer?: TxContext) { return this.store.runInTx(tenantId, (ctx) => this.store.get(ctx, scope), outer); }

  /**
   * Adjust the limits of an existing budget (dimensions not given keep their limit). Emits `budget.limits_changed`
   * with before/after in the same transaction. Callers decide who may raise (src/harness-ops requires an Inbox approval
   * above the risk-tier default).
   */
  setLimits(tenantId: string, scope: BudgetScope, limits: BudgetAmounts, opts: { reservePct?: number; actor: string; taskId?: string; reason?: string; approvalId?: string }, outer?: TxContext): Promise<BudgetRecord> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const bad = (m: string) => new PlatformError('BAD_INPUT', m, 'BUDGET_INVALID');
      for (const [k, v] of Object.entries(limits)) if (v !== undefined && !(v >= 0)) throw bad(`limit ${k} must be ≥ 0`);
      const reservePct = opts.reservePct;
      if (reservePct !== undefined && !(reservePct >= 0 && reservePct < 100)) throw bad('reservePct must be in [0,100)');
      const rec = await this.store.get(ctx, scope, true);
      if (!rec) throw new PlatformError('NOT_FOUND', `no budget for ${skey(scope)}`, 'BUDGET_INVALID');
      const next: BudgetAmounts = { ...rec.limits };
      for (const d of BUDGET_DIMENSIONS) if (limits[d] !== undefined) next[d] = limits[d];
      const at = this.clock.now().toISOString();
      const rp = reservePct ?? rec.reservePct;
      await this.store.setLimits(ctx, rec.budgetId, next, rp, at);
      await this.events.emit({
        eventType: 'budget.limits_changed', tenantId, actor: opts.actor, ...(opts.taskId ? { taskId: opts.taskId } : {}),
        payload: { scope: rec.scope, budgetId: rec.budgetId, before: rec.limits, after: next, reservePctBefore: rec.reservePct, reservePct: rp, reason: opts.reason ?? null, approvalId: opts.approvalId ?? null },
      }, ctx);
      return { ...rec, limits: next, reservePct: rp, updatedAt: at };
    }, outer);
  }

  private async chain(ctx: TxContext, scope: BudgetScope): Promise<BudgetRecord[]> {
    const out: BudgetRecord[] = []; const seen = new Set<string>();
    let cur: BudgetScope | undefined = scope;
    while (cur) {
      if (seen.has(skey(cur))) throw new PlatformError('INTERNAL', `budget hierarchy loop at ${skey(cur)}`, 'BUDGET_INVALID');
      seen.add(skey(cur));
      const rec: BudgetRecord | null = await this.store.get(ctx, cur, true);
      if (!rec) throw out.length === 0 ? new PlatformError('NOT_FOUND', `no budget for ${skey(cur)}`, 'BUDGET_INVALID') : new PlatformError('INTERNAL', `broken budget hierarchy: ${skey(cur)} missing`, 'BUDGET_INVALID');
      out.push(rec);
      cur = rec.parent;
    }
    return out.reverse();
  }

  private evaluate(chain: BudgetRecord[], amount: BudgetAmounts, wrapUp: boolean): Omit<ChargeResult, 'applied'> {
    const evaluations: ScopeEvaluation[] = chain.map((rec) => {
      const dims = BUDGET_DIMENSIONS.map((d) => evaluateDimension(rec, d, amount[d] ?? 0, wrapUp)).filter((x): x is DimensionEvaluation => !!x);
      return { scope: rec.scope, budgetId: rec.budgetId, verdict: dims.reduce<BudgetVerdict>((v, d) => (rank[d.verdict] > rank[v] ? d.verdict : v), 'ok'), dimensions: dims };
    });
    let decisive: ChargeResult['decisive']; let worst: BudgetVerdict = 'ok';
    for (const e of evaluations) for (const d of e.dimensions) {
      if (!decisive || rank[d.verdict] > rank[worst] || (rank[d.verdict] === rank[worst] && d.pctOfUsable > decisive.pctOfUsable)) { worst = d.verdict; decisive = { scope: e.scope, dimension: d.dimension, pctOfUsable: d.pctOfUsable }; }
    }
    return { verdict: worst, evaluations, ...(decisive ? { decisive } : {}) };
  }
  private validateAmount(a: BudgetAmounts) { for (const [k, v] of Object.entries(a)) if (v !== undefined && !(v >= 0)) throw new PlatformError('BAD_INPUT', `amount ${k} must be ≥ 0`, 'BUDGET_INVALID'); }

  /** Dry run. */
  check(tenantId: string, scope: BudgetScope, amount: BudgetAmounts, opts: { wrapUp?: boolean } = {}, outer?: TxContext): Promise<ChargeResult> {
    this.validateAmount(amount);
    return this.store.runInTx(tenantId, async (ctx) => ({ ...this.evaluate(await this.chain(ctx, scope), amount, !!opts.wrapUp), applied: false }), outer);
  }
  /** Pre-flight + apply on every ancestor unless deny. */
  charge(tenantId: string, scope: BudgetScope, amount: BudgetAmounts, opts: { wrapUp?: boolean; actor?: string; taskId?: string } = {}, outer?: TxContext) { return this.apply(tenantId, scope, amount, opts, false, outer); }
  /** Accounts usage that already happened (always applied). */
  record(tenantId: string, scope: BudgetScope, amount: BudgetAmounts, opts: { actor?: string; taskId?: string } = {}, outer?: TxContext) { return this.apply(tenantId, scope, amount, opts, true, outer); }

  private apply(tenantId: string, scope: BudgetScope, amount: BudgetAmounts, opts: { wrapUp?: boolean; actor?: string; taskId?: string }, force: boolean, outer?: TxContext): Promise<ChargeResult> {
    this.validateAmount(amount);
    return this.store.runInTx(tenantId, async (ctx) => {
      const chain = await this.chain(ctx, scope);
      const res = this.evaluate(chain, amount, !!opts.wrapUp);
      if (res.verdict === 'deny' && !force) return { ...res, applied: false };
      const at = this.clock.now().toISOString();
      for (const rec of chain) {
        const before = { ...rec.spent }; const after = { ...rec.spent };
        for (const d of BUDGET_DIMENSIONS) after[d] = before[d] + (amount[d] ?? 0);
        await this.store.setSpent(ctx, rec.budgetId, after, at);
        for (const d of BUDGET_DIMENSIONS) {
          const limit = rec.limits[d];
          if (limit === undefined) continue;
          const usable = limit * (1 - rec.reservePct / 100);
          const pb = usable > 0 ? (before[d] / usable) * 100 : 0;
          const pa = usable > 0 ? (after[d] / usable) * 100 : after[d] > 0 ? Infinity : 0;
          for (const t of THRESHOLDS_PCT) if (pb < t && pa >= t) {
            await this.events.emit({ eventType: 'budget.threshold_reached', tenantId, actor: opts.actor ?? 'system:budget', ...(opts.taskId ? { taskId: opts.taskId } : {}), payload: { scope: rec.scope, budgetId: rec.budgetId, dimension: d, pct: t, spent: after[d], limit, usable, reservePct: rec.reservePct } }, ctx);
          }
        }
      }
      return { ...res, applied: true };
    }, outer);
  }
}

export class InMemoryBudgetStore implements BudgetStore {
  private readonly tx = new InMemoryTx(new Map<string, Map<string, BudgetRecord>>());
  private t(ctx: TxContext) { let m = this.tx.data.get(ctx.tenantId); if (!m) { m = new Map(); this.tx.data.set(ctx.tenantId, m); } return m; }
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext) { return this.tx.run(tenantId, fn, outer); }
  async insert(ctx: TxContext, rec: BudgetRecord) {
    if (this.t(ctx).has(skey(rec.scope))) throw new PlatformError('BAD_INPUT', `budget for ${skey(rec.scope)} already exists`, 'BUDGET_INVALID');
    this.t(ctx).set(skey(rec.scope), structuredClone(rec));
  }
  async get(ctx: TxContext, scope: BudgetScope) { const r = this.t(ctx).get(skey(scope)); return r ? structuredClone(r) : null; }
  async setSpent(ctx: TxContext, budgetId: string, spent: Record<BudgetDimension, number>, at: string) {
    for (const r of this.t(ctx).values()) if (r.budgetId === budgetId) { r.spent = { ...spent }; r.updatedAt = at; }
  }
  async setLimits(ctx: TxContext, budgetId: string, limits: BudgetAmounts, reservePct: number, at: string) {
    for (const r of this.t(ctx).values()) if (r.budgetId === budgetId) { r.limits = { ...limits }; r.reservePct = reservePct; r.updatedAt = at; }
  }
}

type Row = Record<string, unknown>;
const n = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));
function toRecord(r: Row): BudgetRecord {
  const limits: BudgetAmounts = {};
  if (n(r.limit_tokens) !== undefined) limits.tokens = n(r.limit_tokens)!;
  if (n(r.limit_usd) !== undefined) limits.usd = n(r.limit_usd)!;
  if (n(r.limit_wallclock_s) !== undefined) limits.wallClockSec = n(r.limit_wallclock_s)!;
  if (n(r.limit_tool_calls) !== undefined) limits.toolCalls = n(r.limit_tool_calls)!;
  return {
    budgetId: String(r.budget_id), tenantId: String(r.tenant_id), scope: { kind: r.scope_kind as BudgetScopeKind, id: String(r.scope_id) },
    ...(r.parent_scope_kind ? { parent: { kind: r.parent_scope_kind as BudgetScopeKind, id: String(r.parent_scope_id) } } : {}),
    limits, reservePct: Number(r.reserve_pct),
    spent: { tokens: Number(r.spent_tokens ?? 0), usd: Number(r.spent_usd ?? 0), wallClockSec: Number(r.spent_wallclock_s ?? 0), toolCalls: Number(r.spent_tool_calls ?? 0) },
    updatedAt: (r.updated_at instanceof Date ? r.updated_at : new Date(String(r.updated_at))).toISOString(),
  };
}

export class PgBudgetStore implements BudgetStore {
  constructor(private readonly db: Db) {}
  private x(ctx: TxContext): SqlExecutor { if (!ctx.tx) throw new PlatformError('INTERNAL', 'PgBudgetStore requires a transaction context'); return ctx.tx; }
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext): Promise<T> {
    if (outer?.tx) return fn(outer);
    return this.db.withTenant(tenantId, (tx) => fn({ tenantId, tx }));
  }
  async insert(ctx: TxContext, r: BudgetRecord) {
    await this.x(ctx).query(
      `INSERT INTO exec.budgets (budget_id, tenant_id, scope_kind, scope_id, parent_scope_kind, parent_scope_id, limit_tokens, limit_usd, limit_wallclock_s, limit_tool_calls,
         reserve_pct, spent_tokens, spent_usd, spent_wallclock_s, spent_tool_calls, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [r.budgetId, r.tenantId, r.scope.kind, r.scope.id, r.parent?.kind ?? null, r.parent?.id ?? null, r.limits.tokens ?? null, r.limits.usd ?? null, r.limits.wallClockSec ?? null,
        r.limits.toolCalls ?? null, r.reservePct, r.spent.tokens, r.spent.usd, r.spent.wallClockSec, r.spent.toolCalls, r.updatedAt]);
  }
  async get(ctx: TxContext, scope: BudgetScope, forUpdate = false) {
    const r = await this.x(ctx).query<Row>(`SELECT * FROM exec.budgets WHERE scope_kind = $1 AND scope_id = $2 ${forUpdate ? 'FOR UPDATE' : ''}`, [scope.kind, scope.id]);
    return r.rows[0] ? toRecord(r.rows[0]) : null;
  }
  async setSpent(ctx: TxContext, budgetId: string, s: Record<BudgetDimension, number>, at: string) {
    await this.x(ctx).query('UPDATE exec.budgets SET spent_tokens = $2, spent_usd = $3, spent_wallclock_s = $4, spent_tool_calls = $5, updated_at = $6 WHERE budget_id = $1', [budgetId, s.tokens, s.usd, s.wallClockSec, s.toolCalls, at]);
  }
  async setLimits(ctx: TxContext, budgetId: string, l: BudgetAmounts, reservePct: number, at: string) {
    await this.x(ctx).query('UPDATE exec.budgets SET limit_tokens = $2, limit_usd = $3, limit_wallclock_s = $4, limit_tool_calls = $5, reserve_pct = $6, updated_at = $7 WHERE budget_id = $1',
      [budgetId, l.tokens ?? null, l.usd ?? null, l.wallClockSec ?? null, l.toolCalls ?? null, reservePct, at]);
  }
}

/**
 * PDP budget snapshot over the WHOLE chain (task → work item → project → tenant): per dimension, the scope closest to
 * exhaustion (highest % of its usable limit) is reported, so a tenant or project cap is enforced on every tool call even
 * when the task itself has room. No task budget = undefined (nothing to enforce); other failures propagate (the PDP then
 * fails closed).
 */
export async function chainBudget(budgets: Pick<BudgetManager, 'check' | 'get'>, tenantId: string, taskId: string): Promise<{ spentUsd?: number; limitUsd?: number; spentTokens?: number; limitTokens?: number } | undefined> {
  let res: ChargeResult;
  try {
    res = await budgets.check(tenantId, { kind: 'task', id: taskId }, {});
  } catch (e) {
    if (e instanceof PlatformError && e.code === 'NOT_FOUND') return undefined;
    throw e;
  }
  const pick = (dim: BudgetDimension) => {
    let best: DimensionEvaluation | undefined;
    for (const s of res.evaluations) for (const d of s.dimensions) if (d.dimension === dim && (!best || d.pctOfUsable > best.pctOfUsable)) best = d;
    return best;
  };
  const usd = pick('usd'); const tok = pick('tokens');
  const task = await budgets.get(tenantId, { kind: 'task', id: taskId }); // spend is reported even without any limit
  return {
    ...(usd ? { spentUsd: usd.spent, limitUsd: usd.usable } : task ? { spentUsd: task.spent.usd } : {}),
    ...(tok ? { spentTokens: tok.spent, limitTokens: tok.usable } : task ? { spentTokens: task.spent.tokens } : {}),
  };
}
