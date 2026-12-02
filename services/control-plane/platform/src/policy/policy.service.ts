/**
 * PolicyService (PDP facade): maps PolicyRequest → PolicyContext, keeps one engine per tenant settings version,
 * resolves budget snapshots from the platform's own budget ledger, exposes the bundle view and settings updates.
 */
import { z } from 'zod';
import type { Db } from '../db/db.js';
import { Effect, PolicyPhase, type AgentRole, type AutonomyLevel, type PolicyDecision, type RiskTier, type SideEffectClass } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import { hashObject, iso, newId, systemClock, type Clock } from '../common/util.js';
import type { GuardClient } from '../clients/guard.client.js';
import { buildBundle, DEFAULT_BUNDLE, PolicySettings, defaultSettings, type BuiltBundle, type PolicySettingsInput } from './bundle.js';
import type { DecisionLog, DecisionQuery } from './decision-log.js';
import { PolicyEngine } from './engine.js';
import type { PolicyStateStore } from './state.js';
import type { PolicyBudgetSnapshot, PolicyContext, PolicyEvaluation } from './types.js';
import { withSpan } from '../common/telemetry.js';

export interface PolicyRequestInput {
  phase: string; tenantId: string; projectId?: string; principal: string; role?: AgentRole; sessionId: string; taskId?: string;
  autonomy?: AutonomyLevel; riskTier?: RiskTier; capability?: string; action: string; resource: string;
  args?: Record<string, unknown>; effects?: string[]; sideEffectClass?: SideEffectClass; allowedCapabilities?: string[]; content?: string;
}

export interface SettingsRecord { version: number; settings: PolicySettings; settingsHash: string; updatedBy: string; updatedAt: string }
export interface PolicySettingsStore {
  get(tenantId: string, bundle: string): Promise<SettingsRecord | null>;
  put(tenantId: string, bundle: string, rec: SettingsRecord, expectedVersion: number | null): Promise<boolean>;
}

export class InMemoryPolicySettingsStore implements PolicySettingsStore {
  private m = new Map<string, SettingsRecord>();
  async get(t: string, b: string) { const r = this.m.get(`${t}|${b}`); return r ? structuredClone(r) : null; }
  async put(t: string, b: string, rec: SettingsRecord, expected: number | null) {
    const cur = this.m.get(`${t}|${b}`);
    if ((cur?.version ?? null) !== expected) return false;
    this.m.set(`${t}|${b}`, structuredClone(rec)); return true;
  }
}

export class PgPolicySettingsStore implements PolicySettingsStore {
  constructor(private readonly db: Db) {}
  async get(tenantId: string, bundle: string) {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<Record<string, unknown>>('SELECT * FROM policy.bundle_settings WHERE bundle = $1', [bundle]));
    const x = r.rows[0];
    return x ? { version: Number(x.version), settings: PolicySettings.parse(x.settings), settingsHash: String(x.settings_hash), updatedBy: String(x.updated_by), updatedAt: iso(x.updated_at) } : null;
  }
  async put(tenantId: string, bundle: string, rec: SettingsRecord, expected: number | null) {
    return this.db.withTenant(tenantId, async (tx) => {
      if (expected === null) {
        const r = await tx.query(`INSERT INTO policy.bundle_settings (tenant_id, bundle, version, settings, settings_hash, updated_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tenant_id, bundle) DO NOTHING`,
          [tenantId, bundle, rec.version, JSON.stringify(rec.settings), rec.settingsHash, rec.updatedBy, rec.updatedAt]);
        return r.rowCount === 1;
      }
      const r = await tx.query('UPDATE policy.bundle_settings SET version = $3, settings = $4, settings_hash = $5, updated_by = $6, updated_at = $7 WHERE bundle = $1 AND version = $2',
        [bundle, expected, rec.version, JSON.stringify(rec.settings), rec.settingsHash, rec.updatedBy, rec.updatedAt]);
      return r.rowCount === 1;
    });
  }
}

/**
 * Approval re-evaluation convention (services/execution-plane/harness-runner/README.md): after an `ask`, the caller routes the call to the
 * Human Inbox and later re-evaluates the SAME call with `args.__msn_approval = {inbox_item_id, approval_key}`.
 * The PDP answers `allow` once that approval is approved (and bound to this action + args), `deny` if it was rejected /
 * expired / cancelled / bound to something else, and `ask` while it is pending. A fresh `deny` always wins.
 */
export interface ApprovalStatus { itemStatus: string; kind: string; decision?: string; action?: string; packageArgsHash?: string }
export type ApprovalLookup = (tenantId: string, inboxItemId: string) => Promise<ApprovalStatus | null>;

export class PgApprovalLookup {
  constructor(private readonly db: Db) {}
  lookup: ApprovalLookup = async (tenantId, itemId) => {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<Record<string, unknown>>(
      `SELECT i.status, i.kind, a.decision, a.action, a.package FROM exec.inbox_items i LEFT JOIN evidence.approvals a ON a.approval_id = i.approval_id WHERE i.item_id = $1`, [itemId]));
    const x = r.rows[0];
    if (!x) return null;
    const pkg = (x.package ?? {}) as { details?: { args?: unknown } };
    return { itemStatus: String(x.status), kind: String(x.kind), ...(x.decision ? { decision: String(x.decision) } : {}), ...(x.action ? { action: String(x.action) } : {}),
      ...(pkg.details && pkg.details.args !== undefined ? { packageArgsHash: hashObject(pkg.details.args) } : {}) };
  };
}

/** Pseudo-session in policy.session_state that counts uses of an inbox approval (no extra table needed). */
export const approvalUseKey = (inboxItemId: string) => `approval-use:${inboxItemId}`;

export type BudgetResolver = (tenantId: string, taskId: string) => Promise<PolicyBudgetSnapshot | undefined>;
const HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT']);
const strArr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);

export interface PolicyServiceDeps {
  guard: GuardClient; stateStore: PolicyStateStore; decisionLog: DecisionLog; settingsStore: PolicySettingsStore;
  budgetResolver?: BudgetResolver; approvalLookup?: ApprovalLookup;
  /** Task → its work item's risk tier (used for TOOL_RESULT when the caller sends no tier). */
  riskTierResolver?: (tenantId: string, taskId: string) => Promise<RiskTier | undefined>; clock?: Clock; policyTimeoutMs?: number; guardTimeoutMs?: number;
  logger?: { warn(msg: string, data?: Record<string, unknown>): void };
}

export class PolicyService {
  private engines = new Map<string, { key: string; engine: PolicyEngine; bundle: BuiltBundle }>();
  private readonly clock: Clock;
  constructor(private readonly d: PolicyServiceDeps) { this.clock = d.clock ?? systemClock; }

  private async engineFor(tenantId: string): Promise<{ engine: PolicyEngine; bundle: BuiltBundle }> {
    const rec = await this.d.settingsStore.get(tenantId, DEFAULT_BUNDLE.name);
    const key = rec ? `${rec.version}:${rec.settingsHash}` : 'default';
    const hit = this.engines.get(tenantId);
    if (hit && hit.key === key) return hit;
    const bundle = buildBundle(this.d.guard, rec?.settings ?? defaultSettings(), { ...(rec ? { settingsVersion: rec.version } : {}), ...(this.d.guardTimeoutMs ? { guardTimeoutMs: this.d.guardTimeoutMs } : {}) });
    const engine = new PolicyEngine({
      policies: bundle.policies, bundleVersion: bundle.bundleVersion, guard: this.d.guard, stateStore: this.d.stateStore, decisionLog: this.d.decisionLog, clock: this.clock,
      defaultVerdict: bundle.settings.defaultVerdict, denialRisk: bundle.settings.denialRisk, compoundCommandFloor: bundle.settings.compoundCommandFloor,
      protectedPaths: () => bundle.protectedPaths,
      ...(this.d.policyTimeoutMs ? { policyTimeoutMs: this.d.policyTimeoutMs } : {}), ...(this.d.guardTimeoutMs ? { guardTimeoutMs: this.d.guardTimeoutMs } : {}), ...(this.d.logger ? { logger: this.d.logger } : {}),
    });
    const entry = { key, engine, bundle };
    this.engines.set(tenantId, entry);
    return entry;
  }

  /** Builds the engine context. Unknown side-effect class on a tool call is treated as SE4 (most restrictive). */
  async toContext(req: PolicyRequestInput): Promise<PolicyContext> {
    const args = req.args ?? {};
    const ctx: PolicyContext = {
      tenantId: req.tenantId, sessionId: req.sessionId || `task:${req.taskId ?? 'none'}`, actor: req.principal || (req.role ? `agent:${req.role}` : 'unknown'),
      autonomy: req.autonomy ?? 'L0', resource: req.resource, action: req.action, args,
    };
    if (req.projectId) ctx.projectId = req.projectId;
    if (req.role) ctx.role = req.role;
    if (req.riskTier) ctx.riskTier = req.riskTier;
    else if (req.phase === 'TOOL_RESULT' && req.taskId && this.d.riskTierResolver) {
      // the Tool Gateway does not know the work item's tier: resolve it from the task (result screening is per tier)
      const tier = await this.d.riskTierResolver(req.tenantId, req.taskId).catch(() => undefined);
      if (tier) ctx.riskTier = tier;
    }
    if (req.capability) {
      const effects = (req.effects ?? []).filter((e): e is z.infer<typeof Effect> => Effect.options.includes(e as z.infer<typeof Effect>));
      ctx.tool = { toolId: typeof args.tool_id === 'string' ? args.tool_id : req.resource || req.capability, capability: req.capability, sideEffectClass: req.sideEffectClass ?? 'SE4', effects };
      if (args.risk_level === 'low' || args.risk_level === 'medium' || args.risk_level === 'high' || args.risk_level === 'critical') ctx.tool.riskLevel = args.risk_level;
      if (args.data_classification === 'public' || args.data_classification === 'internal' || args.data_classification === 'confidential' || args.data_classification === 'restricted') ctx.tool.dataClassification = args.data_classification;
    }
    const command = typeof args.command === 'string' ? args.command : typeof args.cmd === 'string' ? args.cmd : req.capability?.startsWith('shell.') && req.resource ? req.resource : undefined;
    if (command !== undefined) ctx.command = command;
    const wp = strArr(args.write_paths ?? args.writePaths); if (wp) ctx.writePaths = wp;
    const rp = strArr(args.read_paths ?? args.readPaths); if (rp) ctx.readPaths = rp;
    if (req.phase === 'EGRESS') {
      const raw = typeof args.url === 'string' ? args.url : req.resource;
      try {
        const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
        const method = HTTP_METHODS.has(req.action.toUpperCase()) ? req.action.toUpperCase() : typeof args.method === 'string' ? args.method.toUpperCase() : 'GET';
        ctx.egress = { host: u.hostname, method, path: u.pathname, url: u.toString() };
      } catch { /* no destination → egress policy denies */ }
    }
    if (req.content) {
      try { ctx.content = req.content.trim().startsWith('{') || req.content.trim().startsWith('[') ? JSON.parse(req.content) : req.content; } catch { ctx.content = req.content; }
    } else if (args.content !== undefined) ctx.content = args.content;
    const task: NonNullable<PolicyContext['task']> = {};
    if (req.taskId) task.taskId = req.taskId;
    if (req.allowedCapabilities?.length) task.allowedCapabilities = req.allowedCapabilities;
    const pp = strArr(args.protected_paths); if (pp) task.protectedPaths = pp;
    const fa = strArr(args.forbidden_actions); if (fa) task.forbiddenActions = fa;
    if (typeof args.max_tool_calls === 'number') task.maxToolCalls = args.max_tool_calls;
    if (Object.keys(task).length) ctx.task = task;
    if (req.taskId && this.d.budgetResolver) {
      const b = await this.d.budgetResolver(req.tenantId, req.taskId).catch((e: unknown) => {
        // never silently disable budget rules: the budget policy denies (fail-closed) when the ledger is unreadable
        const message = e instanceof Error ? e.message : String(e);
        ctx.budgetUnavailable = message;
        this.d.logger?.warn('budget lookup failed; budget-governed phases deny', { tenantId: req.tenantId, taskId: req.taskId, phase: req.phase, message });
        return undefined;
      });
      if (b) ctx.budget = { ...b, ...(typeof args.estimated_usd === 'number' ? { estimatedUsd: args.estimated_usd } : {}), ...(typeof args.estimated_tokens === 'number' ? { estimatedTokens: args.estimated_tokens } : {}) };
    }
    if (args.attrs && typeof args.attrs === 'object') ctx.attrs = args.attrs as Record<string, unknown>;
    else ctx.attrs = args;
    return ctx;
  }

  /** Traced PDP entry (span `platform.policy.evaluate`: phase, action/capability, verdict, deciding policies — never args/content). */
  evaluate(req: PolicyRequestInput): Promise<PolicyEvaluation> {
    return withSpan('platform.policy.evaluate', {
      'msn.tenant_id': req.tenantId, 'msn.task_id': req.taskId, 'msn.policy.phase': req.phase, 'msn.policy.action': req.action,
      'msn.policy.capability': req.capability, 'msn.policy.side_effect_class': req.sideEffectClass, 'msn.policy.role': req.role,
    }, async (span) => {
      const ev = await this.evaluateUntraced(req);
      span.setAttributes({
        'msn.policy.verdict': ev.verdict, 'msn.policy.decided_by': ev.decision.decidedBy, 'msn.policy.deciding': ev.decision.decidingPolicies,
        'msn.policy.decision_id': ev.decision.decisionId, 'msn.policy.labels': ev.decision.labels, 'msn.policy.held': ev.held, 'msn.policy.errors': ev.errors.length,
      });
      return ev;
    });
  }

  private async evaluateUntraced(req: PolicyRequestInput): Promise<PolicyEvaluation> {
    const phase = PolicyPhase.safeParse(req.phase);
    if (!phase.success) throw new PlatformError('BAD_INPUT', `unknown policy phase '${req.phase}'`, 'INVALID_INPUT');
    if (!req.tenantId) throw new PlatformError('BAD_INPUT', 'tenant required', 'INVALID_INPUT');
    const { engine } = await this.engineFor(req.tenantId);
    const approval = req.args?.__msn_approval as { inbox_item_id?: unknown; approval_key?: unknown } | undefined;
    // `__msn_guard_ask`: the harness shell analyzer demanded an approval although the bundle may allow the call — the
    // Inbox approval then decides (pending ⇒ ask, rejected ⇒ deny); without this, a guard-ask call presenting a pending
    // or rejected approval was allowed by the bundle's own verdict.
    const guardAsk = req.args?.__msn_guard_ask === true;
    const { __msn_approval: _a, __msn_guard_ask: _g, ...args } = req.args ?? {};
    if (!approval || typeof approval !== 'object') return engine.evaluate(phase.data, await this.toContext({ ...req, args }));
    // re-evaluation of a call that already went to the Inbox: the first ask holds the session-state updates (resolved on
    // the decision via the package's policyDecisionId); polling must not hold them again
    const ev = await engine.evaluate(phase.data, await this.toContext({ ...req, args }), { hold: false });
    if (ev.verdict !== 'ask' && !(guardAsk && ev.verdict === 'allow')) return ev; // a fresh deny always wins
    const itemId = typeof approval.inbox_item_id === 'string' ? approval.inbox_item_id : '';
    let verdict: 'allow' | 'deny' | 'ask' = 'deny'; let why = 'no approval lookup configured (fail-closed)';
    if (this.d.approvalLookup && itemId) {
      const st = await this.d.approvalLookup(req.tenantId, itemId).catch(() => null);
      const callArgs = (args as { args?: unknown }).args;
      if (!st) why = `approval ${itemId} not found for this tenant`;
      else if (st.kind !== 'approval') why = `inbox item ${itemId} is a ${st.kind}, not an approval`;
      else if (st.action && st.action !== req.action && st.action !== req.capability) why = `approval ${itemId} was granted for '${st.action}', not '${req.capability ?? req.action}'`;
      else if (st.packageArgsHash && callArgs === undefined) why = `approval ${itemId} is bound to arguments but the call presents none (fail-closed)`;
      else if (st.packageArgsHash && st.packageArgsHash !== hashObject(callArgs)) why = `approval ${itemId} was granted for different arguments`;
      else if (st.itemStatus === 'open') { verdict = 'ask'; why = `approval ${itemId} pending`; }
      else if (st.decision === 'approved') {
        // single use: an approval authorizes exactly one re-evaluation (atomic counter in policy.session_state)
        const uses = (await this.d.stateStore.apply(req.tenantId, approvalUseKey(itemId), [{ op: 'incr', counter: 'uses', by: 1 }])).counters.uses ?? 0;
        if (uses <= 1) { verdict = 'allow'; why = `approved via inbox ${itemId}`; } else why = `approval ${itemId} was already used (single use)`;
      }
      else why = `approval ${itemId} ${st.decision ?? st.itemStatus}`;
    } else if (!itemId) why = '__msn_approval without inbox_item_id';
    if (verdict === 'ask') return guardAsk && ev.verdict !== 'ask' ? { ...ev, verdict: 'ask' } : ev; // still pending
    const dec = ev.decision;
    const rec = { ...dec, decisionId: newId('pd'), verdict, decidedBy: 'human' as const, decidingPolicies: [`ask:${dec.decisionId}`, `inbox:${itemId}`],
      reason: `${why} (re-evaluation of ${dec.decisionId})`, labels: [...dec.labels.filter((l) => l !== 'ask:resolution'), 'ask:resolution', 'approval:inbox'], createdAt: this.clock.now().toISOString() };
    delete (rec as { transformed?: unknown }).transformed;
    await this.d.decisionLog.record(rec);
    return { ...ev, verdict, decision: rec, held: false };
  }

  async resolveAsk(tenantId: string, decisionId: string, approved: boolean, approver: string) {
    const { engine } = await this.engineFor(tenantId);
    const r = await engine.resolveAsk(tenantId, decisionId, approved, approver);
    if (!r.resolved) throw new PlatformError('NOT_FOUND', `no pending ask ${decisionId} (unknown or already resolved)`, 'NOT_FOUND');
    return r.decision!;
  }

  listDecisions(tenantId: string, q: DecisionQuery = {}): Promise<PolicyDecision[]> { return this.d.decisionLog.list(tenantId, q); }
  getDecision(tenantId: string, id: string) { return this.d.decisionLog.get(tenantId, id); }

  async bundleView(tenantId: string, bundle: string) {
    if (bundle !== DEFAULT_BUNDLE.name) throw new PlatformError('NOT_FOUND', `policy bundle ${bundle} not found (bundles are code; available: ${DEFAULT_BUNDLE.name})`, 'NOT_FOUND');
    const rec = await this.d.settingsStore.get(tenantId, bundle);
    const { bundle: b } = await this.engineFor(tenantId);
    return {
      name: b.name, version: b.version, bundleVersion: b.bundleVersion, settingsVersion: rec?.version ?? 0, settings: b.settings, settingsHash: b.settingsHash,
      policies: b.policies.map((p) => ({ id: p.id, scope: p.scope, kind: 'code' as const, description: p.description, phases: p.phases === 'all' ? ('all' as const) : [...p.phases], shellAware: !!p.shellAware })),
      updatedAt: rec?.updatedAt ?? null, updatedBy: rec?.updatedBy ?? null,
    };
  }

  /** Admin: publish new PARAMETERS for the code-defined bundle (optimistic concurrency on settingsVersion). */
  async putSettings(tenantId: string, bundle: string, input: PolicySettingsInput, by: string, expectedVersion?: number) {
    if (bundle !== DEFAULT_BUNDLE.name) throw new PlatformError('NOT_FOUND', `policy bundle ${bundle} not found`, 'NOT_FOUND');
    const settings = PolicySettings.parse(input);
    const cur = await this.d.settingsStore.get(tenantId, bundle);
    if (expectedVersion !== undefined && (cur?.version ?? 0) !== expectedVersion) throw new PlatformError('BUSY', `settings are at version ${cur?.version ?? 0}, expected ${expectedVersion}`, 'CONCURRENT_MODIFICATION');
    const rec: SettingsRecord = { version: (cur?.version ?? 0) + 1, settings, settingsHash: hashObject(settings), updatedBy: by, updatedAt: this.clock.now().toISOString() };
    if (!(await this.d.settingsStore.put(tenantId, bundle, rec, cur?.version ?? null))) throw new PlatformError('BUSY', 'policy settings changed concurrently', 'CONCURRENT_MODIFICATION');
    this.engines.delete(tenantId);
    return this.bundleView(tenantId, bundle);
  }
}
