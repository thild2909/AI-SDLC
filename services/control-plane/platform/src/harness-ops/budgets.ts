/**
 * Budget control for the console (docs/03 §5.1 AX8, docs/06 §4): view and adjust per-task and per-agent-run budget
 * limits through the existing BudgetManager (exec.budgets, enforced by the PDP's BudgetPolicy on every tool call).
 * Lowering, or raising within the risk-tier default, applies immediately (lead/admin). Raising ANY dimension above the
 * tier default creates an Inbox approval (approver ≠ requester) and a pending request (exec.harness_budget_requests);
 * the limits change only once that approval is approved. Every change is an intervention + a hash-chained event.
 */
import type { Db } from '../db/db.js';
import type { AgentRole, RiskTier } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import type { TxContext } from '../common/tx.js';
import { iso, newId, systemClock, type Clock } from '../common/util.js';
import type { EventSink } from '../events/sink.js';
import type { InboxService } from '../inbox/inbox.service.js';
import type { InterventionLogger } from '../inbox/interventions.js';
import type { BudgetAmounts, BudgetManager, BudgetRecord, BudgetScope } from '../work/budget.js';
import { aboveTierDefault, tierBudget, type TierBudget } from './tier-defaults.js';
import type { SetBudgetInput } from './model.js';

export type BudgetScopeKind = 'task' | 'agent_run';
export interface ScopeInfo { kind: BudgetScopeKind; id: string; taskId: string; workItemId: string; projectId: string; riskTier: RiskTier; role?: AgentRole; planned?: Partial<TierBudget> }
/** Resolves the task context of a budget scope (tenant-scoped; NOT_FOUND across tenants). */
export interface ScopeResolver { resolve(tenantId: string, scope: { kind: BudgetScopeKind; id: string }): Promise<ScopeInfo> }

export interface BudgetRequest {
  requestId: string; tenantId: string; scope: { kind: BudgetScopeKind; id: string }; riskTier: RiskTier; currentLimits: BudgetAmounts; proposedLimits: BudgetAmounts; tierDefault: TierBudget;
  reservePct: number | null; reason: string; requestedBy: string; approvalId: string; inboxItemId: string; packageHash: string; status: 'pending' | 'applied' | 'rejected';
  decidedNote: string | null; createdAt: string; resolvedAt: string | null;
}
export interface BudgetRequestStore {
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext): Promise<T>;
  insert(ctx: TxContext, r: BudgetRequest): Promise<void>;
  resolve(ctx: TxContext, requestId: string, status: 'applied' | 'rejected', note: string, at: string): Promise<boolean>;
  list(ctx: TxContext, filter: { status?: BudgetRequest['status']; scope?: { kind: BudgetScopeKind; id: string } }): Promise<BudgetRequest[]>;
  listBudgets(ctx: TxContext): Promise<BudgetRecord[]>;
}

export interface BudgetView {
  scope: { kind: BudgetScopeKind; id: string }; taskId: string; workItemId: string; riskTier: RiskTier; role: AgentRole | null;
  budget: { limits: BudgetAmounts; reservePct: number; spent: BudgetRecord['spent']; updatedAt: string } | null;
  tierDefault: TierBudget; planned: Partial<TierBudget> | null; pending: BudgetRequest | null; history: BudgetRequest[];
}
export type SetBudgetResult = { status: 'applied'; view: BudgetView } | { status: 'pending_approval'; request: BudgetRequest; aboveDefault: string[]; view: BudgetView };

export interface HarnessBudgetDeps {
  budgets: BudgetManager; requests: BudgetRequestStore; resolver: ScopeResolver; inbox: InboxService; interventions: InterventionLogger; events: EventSink; clock?: Clock;
}
export interface Actor { tenantId: string; ref: string }

export const BUDGET_ACTION = 'harness.budget.raise';

export class HarnessBudgetService {
  private readonly clock: Clock;
  constructor(private readonly d: HarnessBudgetDeps) { this.clock = d.clock ?? systemClock; }

  async view(tenantId: string, scope: { kind: BudgetScopeKind; id: string }): Promise<BudgetView> {
    const info = await this.d.resolver.resolve(tenantId, scope);
    await this.reconcile(tenantId);
    return this.d.requests.runInTx(tenantId, async (ctx) => this.viewOf(ctx, tenantId, info));
  }

  private async viewOf(ctx: TxContext, tenantId: string, info: ScopeInfo): Promise<BudgetView> {
    const rec = await this.d.budgets.get(tenantId, { kind: info.kind, id: info.id }, ctx);
    const history = await this.d.requests.list(ctx, { scope: { kind: info.kind, id: info.id } });
    return {
      scope: { kind: info.kind, id: info.id }, taskId: info.taskId, workItemId: info.workItemId, riskTier: info.riskTier, role: info.role ?? null,
      budget: rec ? { limits: rec.limits, reservePct: rec.reservePct, spent: rec.spent, updatedAt: rec.updatedAt } : null,
      tierDefault: tierBudget(info.riskTier, info.role), planned: info.planned ?? null, pending: history.find((h) => h.status === 'pending') ?? null, history,
    };
  }

  /** Budgets of task / agent-run scope defined for the tenant + pending requests (tenant-scoped). */
  async list(tenantId: string) {
    await this.reconcile(tenantId);
    return this.d.requests.runInTx(tenantId, async (ctx) => ({
      budgets: (await this.d.requests.listBudgets(ctx)).filter((b) => b.scope.kind === 'task' || b.scope.kind === 'agent_run'),
      pending: await this.d.requests.list(ctx, { status: 'pending' }),
    }));
  }

  /**
   * Cost accounting (harness `usage.recorded`, CUMULATIVE usage of one agent run): charges `cumulative − already
   * accrued` on the agent_run budget and, through BudgetManager.record, on every ancestor (task → work item → project →
   * tenant). Runs in the caller's transaction (the same one that appends the event), so an event and its charge commit
   * together; replays, duplicates and out-of-order reports never double-charge (the delta is clamped at 0 per
   * dimension). Missing budgets are created unlimited: limits come from operators / approvals, accrual only counts.
   */
  async accrue(tenantId: string, input: { taskId: string; agentRunId: string; cumulative: BudgetAmounts; actor?: string }, ctx: TxContext): Promise<{ charged: BudgetAmounts }> {
    if (!input.taskId || !input.agentRunId) throw new PlatformError('BAD_INPUT', 'usage.recorded needs task_id and execution_id (agent run)');
    const info = await this.d.resolver.resolve(tenantId, { kind: 'task', id: input.taskId });
    await this.ensureChain(tenantId, { ...info, kind: 'agent_run', id: input.agentRunId }, ctx);
    // lock the whole chain (SELECT … FOR UPDATE) BEFORE reading what was accrued: concurrent reports serialise here
    await this.d.budgets.check(tenantId, { kind: 'agent_run', id: input.agentRunId }, {}, {}, ctx);
    const run = await this.d.budgets.get(tenantId, { kind: 'agent_run', id: input.agentRunId }, ctx);
    const charged: BudgetAmounts = {};
    for (const dim of ['tokens', 'usd', 'wallClockSec', 'toolCalls'] as const) {
      const total = Number(input.cumulative[dim] ?? 0);
      const delta = Number.isFinite(total) ? total - (run?.spent[dim] ?? 0) : 0;
      if (delta > 0) charged[dim] = delta;
    }
    if (Object.keys(charged).length) {
      await this.d.budgets.record(tenantId, { kind: 'agent_run', id: input.agentRunId }, charged, { actor: input.actor ?? 'system:harness', taskId: input.taskId }, ctx);
    }
    return { charged };
  }

  /** Ancestor budgets (tenant → project → work item → task) are created unlimited when missing. */
  private async ensureChain(tenantId: string, info: ScopeInfo, ctx: TxContext): Promise<void> {
    const chain: Array<{ scope: BudgetScope; parent?: BudgetScope }> = [
      { scope: { kind: 'tenant', id: tenantId } },
      { scope: { kind: 'project', id: info.projectId }, parent: { kind: 'tenant', id: tenantId } },
      { scope: { kind: 'work_item', id: info.workItemId }, parent: { kind: 'project', id: info.projectId } },
      { scope: { kind: 'task', id: info.taskId }, parent: { kind: 'work_item', id: info.workItemId } },
    ];
    for (const c of chain) {
      if (!(await this.d.budgets.get(tenantId, c.scope, ctx))) await this.d.budgets.define(tenantId, { scope: c.scope, ...(c.parent ? { parent: c.parent } : {}), limits: {} }, ctx);
    }
    if (info.kind === 'agent_run' && !(await this.d.budgets.get(tenantId, { kind: 'agent_run', id: info.id }, ctx))) {
      await this.d.budgets.define(tenantId, { scope: { kind: 'agent_run', id: info.id }, parent: { kind: 'task', id: info.taskId }, limits: {} }, ctx);
    }
  }

  async set(actor: Actor, input: SetBudgetInput): Promise<SetBudgetResult> {
    const tenantId = actor.tenantId;
    const info = await this.d.resolver.resolve(tenantId, input.scope);
    const def = tierBudget(info.riskTier, info.role);
    const limits: BudgetAmounts = { ...input.limits };
    const above = aboveTierDefault(limits, def);
    const now = this.clock.now().toISOString();
    const result = await this.d.requests.runInTx(tenantId, async (ctx): Promise<SetBudgetResult> => {
      const existing = await this.d.requests.list(ctx, { status: 'pending', scope: input.scope });
      if (existing.length) throw new PlatformError('BUSY', `a budget change for ${input.scope.kind} ${input.scope.id} is already waiting for approval (${existing[0]!.inboxItemId})`, 'BUDGET_REQUEST_PENDING');
      const iv = await this.d.interventions.record(tenantId, { type: 'policy_override', reasonCode: 'OTHER', actor: actor.ref, taskId: info.taskId, workItemId: info.workItemId,
        payloadRef: `budget:${input.scope.kind}:${input.scope.id}` }, ctx);
      await this.ensureChain(tenantId, info, ctx);
      const rec = (await this.d.budgets.get(tenantId, { kind: info.kind, id: info.id }, ctx))!;
      if (!above.length) {
        await this.d.budgets.setLimits(tenantId, { kind: info.kind, id: info.id }, limits, { ...(input.reservePct !== undefined ? { reservePct: input.reservePct } : {}), actor: actor.ref, taskId: info.taskId, reason: input.reason }, ctx);
        await this.d.events.emit({ eventType: 'harness.budget_changed', tenantId, taskId: info.taskId, workItemId: info.workItemId, actor: actor.ref,
          payload: { scope: input.scope, before: rec.limits, after: { ...rec.limits, ...limits }, tierDefault: def, interventionId: iv.interventionId, reason: input.reason } }, ctx);
        return { status: 'applied', view: await this.viewOf(ctx, tenantId, info) };
      }
      const { item, approval } = await this.d.inbox.requestApproval(tenantId, {
        title: `Raise ${input.scope.kind.replace('_', ' ')} budget ${input.scope.id} above the ${info.riskTier} default`, requestedBy: actor.ref, slaMinutes: 240,
        package: {
          action: BUDGET_ACTION, sideEffectClass: 'SE2',
          impact: { summary: `${actor.ref} asks to raise ${above.join(', ')} for ${input.scope.kind} ${input.scope.id} (task ${info.taskId}) above the ${info.riskTier} tier default. Reason: ${input.reason}`, affectedComponents: [`task:${info.taskId}`], blastRadius: 'low' },
          risk: { tier: info.riskTier, notes: 'cost / runaway-agent risk' },
          details: { scope: input.scope, taskId: info.taskId, workItemId: info.workItemId, current: rec.limits, proposed: limits, tierDefault: def, aboveDefault: above, reservePct: input.reservePct ?? null },
        },
      }, ctx);
      const req: BudgetRequest = {
        requestId: newId('req'), tenantId, scope: input.scope, riskTier: info.riskTier, currentLimits: rec.limits, proposedLimits: limits, tierDefault: def, reservePct: input.reservePct ?? null,
        reason: input.reason, requestedBy: actor.ref, approvalId: approval.approvalId, inboxItemId: item.itemId, packageHash: approval.packageHash, status: 'pending', decidedNote: null, createdAt: now, resolvedAt: null,
      };
      await this.d.requests.insert(ctx, req);
      await this.d.events.emit({ eventType: 'harness.budget_change_requested', tenantId, taskId: info.taskId, workItemId: info.workItemId, actor: actor.ref,
        payload: { requestId: req.requestId, scope: input.scope, proposed: limits, tierDefault: def, aboveDefault: above, inboxItemId: item.itemId, approvalId: approval.approvalId, interventionId: iv.interventionId } }, ctx);
      return { status: 'pending_approval', request: req, aboveDefault: above, view: await this.viewOf(ctx, tenantId, info) };
    });
    return result;
  }

  /**
   * Applies approved requests and closes rejected / expired ones. Idempotent; called on reads and on every
   * `approval.decided` event for a budget raise (src/harness-ops/harness-ops.module.ts).
   */
  async reconcile(tenantId: string): Promise<{ applied: string[]; rejected: string[] }> {
    const out = { applied: [] as string[], rejected: [] as string[] };
    const pending = await this.d.requests.runInTx(tenantId, (ctx) => this.d.requests.list(ctx, { status: 'pending' }));
    for (const r of pending) {
      await this.d.requests.runInTx(tenantId, async (ctx) => {
        const a = await this.d.inbox.getApproval(tenantId, r.approvalId, ctx);
        const item = await this.d.inbox.getItem(tenantId, r.inboxItemId, ctx).catch(() => null);
        const at = this.clock.now().toISOString();
        if (a?.decision === 'approved' && a.packageHash === r.packageHash && item?.status === 'decided') {
          if (!(await this.d.requests.resolve(ctx, r.requestId, 'applied', `approved by ${[a.approver, a.secondApprover].filter(Boolean).join(', ')}`, at))) return;
          const info = await this.d.resolver.resolve(tenantId, r.scope);
          await this.ensureChain(tenantId, info, ctx);
          await this.d.budgets.setLimits(tenantId, r.scope, r.proposedLimits, { ...(r.reservePct !== null ? { reservePct: r.reservePct } : {}), actor: a.approver ? a.approver : 'inbox', taskId: info.taskId, reason: r.reason, approvalId: r.approvalId }, ctx);
          await this.d.events.emit({ eventType: 'harness.budget_changed', tenantId, taskId: info.taskId, workItemId: info.workItemId, actor: a.approver ?? 'inbox',
            payload: { scope: r.scope, before: r.currentLimits, after: { ...r.currentLimits, ...r.proposedLimits }, tierDefault: r.tierDefault, requestId: r.requestId, approvalId: r.approvalId, requestedBy: r.requestedBy } }, ctx);
          out.applied.push(r.requestId);
        } else if (a?.decision === 'rejected' || a?.decision === 'expired' || (item && ['expired', 'cancelled'].includes(item.status))) {
          if (!(await this.d.requests.resolve(ctx, r.requestId, 'rejected', `approval ${a?.decision ?? item?.status}`, at))) return;
          const info = await this.d.resolver.resolve(tenantId, r.scope).catch(() => null);
          await this.d.events.emit({ eventType: 'harness.budget_change_rejected', tenantId, ...(info ? { taskId: info.taskId, workItemId: info.workItemId } : {}), actor: a?.approver ?? 'system:inbox',
            payload: { requestId: r.requestId, scope: r.scope, approvalId: r.approvalId, decision: a?.decision ?? item?.status ?? 'unknown' } }, ctx);
          out.rejected.push(r.requestId);
        }
      });
    }
    return out;
  }
}

// ---------------------------------------------------------------- stores
const rowToRequest = (x: Record<string, unknown>): BudgetRequest => ({
  requestId: String(x.request_id), tenantId: String(x.tenant_id), scope: { kind: x.scope_kind as BudgetScopeKind, id: String(x.scope_id) }, riskTier: x.risk_tier as RiskTier,
  currentLimits: x.current_limits as BudgetAmounts, proposedLimits: x.proposed_limits as BudgetAmounts, tierDefault: x.tier_default as TierBudget,
  reservePct: x.reserve_pct === null || x.reserve_pct === undefined ? null : Number(x.reserve_pct), reason: String(x.reason), requestedBy: String(x.requested_by), approvalId: String(x.approval_id),
  inboxItemId: String(x.inbox_item_id), packageHash: String(x.package_hash), status: x.status as BudgetRequest['status'], decidedNote: x.decided_note ? String(x.decided_note) : null,
  createdAt: iso(x.created_at), resolvedAt: x.resolved_at ? iso(x.resolved_at) : null,
});

export class PgBudgetRequestStore implements BudgetRequestStore {
  constructor(private readonly db: Db) {}
  private x(ctx: TxContext) { if (!ctx.tx) throw new PlatformError('INTERNAL', 'PgBudgetRequestStore requires a transaction context'); return ctx.tx; }
  runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext): Promise<T> {
    if (outer?.tx) return fn(outer);
    return this.db.withTenant(tenantId, (tx) => fn({ tenantId, tx }));
  }
  async insert(ctx: TxContext, r: BudgetRequest) {
    await this.x(ctx).query(`INSERT INTO exec.harness_budget_requests (request_id, tenant_id, scope_kind, scope_id, risk_tier, current_limits, proposed_limits, tier_default, reserve_pct, reason,
      requested_by, approval_id, inbox_item_id, package_hash, status, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
    [r.requestId, r.tenantId, r.scope.kind, r.scope.id, r.riskTier, JSON.stringify(r.currentLimits), JSON.stringify(r.proposedLimits), JSON.stringify(r.tierDefault), r.reservePct, r.reason,
      r.requestedBy, r.approvalId, r.inboxItemId, r.packageHash, r.status, r.createdAt]);
  }
  async resolve(ctx: TxContext, id: string, status: 'applied' | 'rejected', note: string, at: string) {
    const r = await this.x(ctx).query(`UPDATE exec.harness_budget_requests SET status = $2, decided_note = $3, resolved_at = $4 WHERE request_id = $1 AND status = 'pending'`, [id, status, note, at]);
    return r.rowCount === 1;
  }
  async list(ctx: TxContext, f: { status?: BudgetRequest['status']; scope?: { kind: BudgetScopeKind; id: string } }) {
    const cond: string[] = []; const args: unknown[] = [];
    if (f.status) { args.push(f.status); cond.push(`status = $${args.length}`); }
    if (f.scope) { args.push(f.scope.kind, f.scope.id); cond.push(`scope_kind = $${args.length - 1} AND scope_id = $${args.length}`); }
    const r = await this.x(ctx).query<Record<string, unknown>>(`SELECT * FROM exec.harness_budget_requests ${cond.length ? `WHERE ${cond.join(' AND ')}` : ''} ORDER BY created_at DESC, request_id DESC LIMIT 200`, args);
    return r.rows.map(rowToRequest);
  }
  async listBudgets(ctx: TxContext): Promise<BudgetRecord[]> {
    const r = await this.x(ctx).query<Record<string, unknown>>(`SELECT * FROM exec.budgets WHERE scope_kind IN ('task','agent_run') ORDER BY updated_at DESC LIMIT 500`);
    const num = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));
    return r.rows.map((x) => {
      const limits: BudgetAmounts = {};
      if (num(x.limit_tokens) !== undefined) limits.tokens = num(x.limit_tokens)!;
      if (num(x.limit_usd) !== undefined) limits.usd = num(x.limit_usd)!;
      if (num(x.limit_wallclock_s) !== undefined) limits.wallClockSec = num(x.limit_wallclock_s)!;
      if (num(x.limit_tool_calls) !== undefined) limits.toolCalls = num(x.limit_tool_calls)!;
      return { budgetId: String(x.budget_id), tenantId: String(x.tenant_id), scope: { kind: x.scope_kind as BudgetScope['kind'], id: String(x.scope_id) },
        ...(x.parent_scope_kind ? { parent: { kind: x.parent_scope_kind as BudgetScope['kind'], id: String(x.parent_scope_id) } } : {}), limits, reservePct: Number(x.reserve_pct),
        spent: { tokens: Number(x.spent_tokens ?? 0), usd: Number(x.spent_usd ?? 0), wallClockSec: Number(x.spent_wallclock_s ?? 0), toolCalls: Number(x.spent_tool_calls ?? 0) }, updatedAt: iso(x.updated_at) };
    });
  }
}

/** In-memory store for unit tests (shares the BudgetManager's in-memory records through `budgets`). */
export class InMemoryBudgetRequestStore implements BudgetRequestStore {
  private readonly rows = new Map<string, BudgetRequest>();
  constructor(private readonly budgetsOf: (tenantId: string) => Promise<BudgetRecord[]> = async () => []) {}
  async runInTx<T>(tenantId: string, fn: (ctx: TxContext) => Promise<T>, outer?: TxContext): Promise<T> { return fn(outer ?? { tenantId }); }
  async insert(ctx: TxContext, r: BudgetRequest) {
    if ([...this.rows.values()].some((x) => x.tenantId === r.tenantId && x.status === 'pending' && x.scope.kind === r.scope.kind && x.scope.id === r.scope.id)) throw new PlatformError('BUSY', 'pending request exists');
    this.rows.set(r.requestId, structuredClone({ ...r, tenantId: ctx.tenantId }));
  }
  async resolve(ctx: TxContext, id: string, status: 'applied' | 'rejected', note: string, at: string) {
    const r = this.rows.get(id);
    if (!r || r.tenantId !== ctx.tenantId || r.status !== 'pending') return false;
    this.rows.set(id, { ...r, status, decidedNote: note, resolvedAt: at });
    return true;
  }
  async list(ctx: TxContext, f: { status?: BudgetRequest['status']; scope?: { kind: BudgetScopeKind; id: string } }) {
    return [...this.rows.values()].filter((r) => r.tenantId === ctx.tenantId && (!f.status || r.status === f.status) && (!f.scope || (r.scope.kind === f.scope.kind && r.scope.id === f.scope.id)))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map((r) => structuredClone(r));
  }
  async listBudgets(ctx: TxContext) { return this.budgetsOf(ctx.tenantId); }
}
