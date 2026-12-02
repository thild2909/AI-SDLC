/**
 * Policy Decision Point (S6) — docs/03 §8.1.
 *  1. load session state; when ctx.command is set the Rust guard parses it to argv segments FIRST
 *     (guard unreachable / unparseable ⇒ deny, decidedBy=system);
 *  2. policies run in scope order platform → tenant → project → role → session; DENY at any scope is final;
 *     TRANSFORM outputs chain into the next policy's input;
 *  3. shell-aware policies run once per segment — strictest segment wins, a compound never inherits an allow;
 *  4. policy error/timeout: fail-closed phases ⇒ deny (system); other phases ⇒ skipped + logged (fail-open);
 *  5. state updates commit on allow/transform/deny, are HELD on ask and committed only by resolveAsk(approved);
 *  6. every decision is appended to the decision log.
 */
import { FAIL_CLOSED_PHASES, PolicyScope, PolicyVerdict, TIER_PROFILES, compareAutonomy, type AutonomyLevel, type DecidedBy, type PolicyDecision, type PolicyPhase } from '../common/contracts.js';
import { newId, systemClock, type Clock } from '../common/util.js';
import type { GuardClient, ShellAnalysis } from '../clients/guard.client.js';
import { InMemoryDecisionLog, type DecisionLog } from './decision-log.js';
import { commandName } from './glob.js';
import { applyStateUpdates, InMemoryPolicyStateStore, type PolicyStateStore } from './state.js';
import type { Policy, PolicyContext, PolicyEvaluation, PolicyInput, PolicyOutcome, SessionState, ShellPart, StateUpdate } from './types.js';

export const VERDICT_STRICTNESS: Record<PolicyVerdict, number> = { allow: 0, transform: 1, ask: 2, deny: 3 };

/** Autonomy actually in force: requested autonomy capped by the risk tier's max (docs/03 §3.1). */
export function effectiveAutonomy(ctx: Pick<PolicyContext, 'autonomy' | 'riskTier'>): AutonomyLevel {
  if (!ctx.riskTier) return ctx.autonomy;
  const cap = TIER_PROFILES[ctx.riskTier].maxAutonomy;
  return compareAutonomy(ctx.autonomy, cap) <= 0 ? ctx.autonomy : cap;
}

export interface PolicyEngineOptions {
  policies: Policy[]; bundleVersion: string; guard: GuardClient;
  stateStore?: PolicyStateStore; decisionLog?: DecisionLog; clock?: Clock;
  policyTimeoutMs?: number; guardTimeoutMs?: number; denialRisk?: number;
  defaultVerdict?: 'allow' | 'deny'; compoundCommandFloor?: 'ask' | null;
  protectedPaths?: () => string[];
  logger?: { warn(msg: string, data?: Record<string, unknown>): void };
}

interface Hit { policy: Policy; outcome: PolicyOutcome }
interface PassResult { hits: Hit[]; deny?: Hit; content: unknown; errors: { policyId: string; message: string }[]; failClosed?: { policyId: string; message: string } }
interface Final { verdict: PolicyVerdict; decidedBy: DecidedBy; deciding: string[]; reason: string; labels: string[]; updates: StateUpdate[]; content: unknown; errors: { policyId: string; message: string }[]; shell?: ShellAnalysis }

class PolicyTimeoutError extends Error {}
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new PolicyTimeoutError(`timed out after ${ms}ms`)), ms); });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}
function selectorMatches(p: Policy, ctx: PolicyContext): boolean {
  const s = p.selector;
  if (!s) return true;
  return (s.tenantId === undefined || s.tenantId === ctx.tenantId) && (s.projectId === undefined || s.projectId === ctx.projectId)
    && (s.role === undefined || s.role === ctx.role) && (s.sessionId === undefined || s.sessionId === ctx.sessionId);
}
const freeze = (s: SessionState): Readonly<SessionState> => Object.freeze({ labels: Object.freeze([...s.labels]) as string[], counters: Object.freeze({ ...s.counters }), riskScore: s.riskScore });
function validateOutcome(o: PolicyOutcome): void {
  if (!PolicyVerdict.options.includes(o.verdict)) throw new Error(`invalid verdict ${String(o.verdict)}`);
  if (typeof o.reason !== 'string') throw new Error('policy outcome requires a reason');
  if (o.verdict === 'transform' && !Object.hasOwn(o, 'transformed')) throw new Error('transform verdict requires transformed content');
}

export class PolicyEngine {
  readonly policies: Policy[];
  readonly bundleVersion: string;
  readonly stateStore: PolicyStateStore;
  readonly decisionLog: DecisionLog;
  private readonly clock: Clock;
  private readonly o: PolicyEngineOptions;

  constructor(opts: PolicyEngineOptions) {
    const ids = new Set<string>();
    for (const p of opts.policies) {
      if (ids.has(p.id)) throw new Error(`duplicate policy id ${p.id}`);
      ids.add(p.id);
      PolicyScope.parse(p.scope);
    }
    this.o = opts;
    this.policies = [...opts.policies];
    this.bundleVersion = opts.bundleVersion;
    this.stateStore = opts.stateStore ?? new InMemoryPolicyStateStore();
    this.decisionLog = opts.decisionLog ?? new InMemoryDecisionLog();
    this.clock = opts.clock ?? systemClock;
  }

  applicable(phase: PolicyPhase, ctx: PolicyContext): Policy[] {
    const order = PolicyScope.options;
    return this.policies.map((p, i) => ({ p, i }))
      .filter(({ p }) => (p.phases === 'all' || p.phases.includes(phase)) && selectorMatches(p, ctx))
      .sort((a, b) => order.indexOf(a.p.scope) - order.indexOf(b.p.scope) || a.i - b.i)
      .map(({ p }) => p);
  }

  private async analyze(ctx: PolicyContext): Promise<{ ok: true; shell: ShellAnalysis } | { ok: false; reason: string; label: string }> {
    try {
      const shell = await withTimeout(this.o.guard.analyzeShell({ command: ctx.command!, autonomy: effectiveAutonomy(ctx), protectedPaths: [...(this.o.protectedPaths?.() ?? []), ...(ctx.task?.protectedPaths ?? [])] }), this.o.guardTimeoutMs ?? 1500);
      if (!shell.parseOk) return { ok: false, reason: `unparseable shell command: ${shell.reasons.join('; ') || 'parse error'}`, label: 'shell:unparseable' };
      return { ok: true, shell: { ...shell, segments: shell.segments.map((s) => ({ ...s, argv: s.argv.length ? [commandName(s.argv[0]!), ...s.argv.slice(1)] : s.argv })) } };
    } catch (e) {
      return { ok: false, reason: `shell analysis unavailable (guard): ${e instanceof Error ? e.message : String(e)}`, label: 'shell:analysis_unavailable' };
    }
  }

  /** `opts.hold: false` — an `ask` holds no session-state updates (re-evaluation of a call whose approval is pending: the
   * first ask already holds them, resolved by resolveAsk on the decision; holding again per poll only leaked rows). */
  async evaluate(phase: PolicyPhase, ctx: PolicyContext, opts: { hold?: boolean } = {}): Promise<PolicyEvaluation> {
    return this.evaluateInner(phase, ctx, opts.hold !== false);
  }

  private async evaluateInner(phase: PolicyPhase, ctx: PolicyContext, hold: boolean): Promise<PolicyEvaluation> {
    const failClosed = FAIL_CLOSED_PHASES.has(phase);
    const state = await this.stateStore.get(ctx.tenantId, ctx.sessionId);
    const policies = this.applicable(phase, ctx);

    let shell: ShellAnalysis | undefined;
    if (ctx.command !== undefined) {
      const a = await this.analyze(ctx);
      // a command that cannot be analysed is never executed, whatever the phase
      if (!a.ok) return this.finish(phase, ctx, state, hold, { verdict: 'deny', decidedBy: 'system', deciding: ['engine.shell-analysis'], reason: a.reason, labels: [a.label], updates: [], content: ctx.content, errors: [] });
      shell = a.shell;
    }
    const base: PolicyInput = { phase, ctx, state: freeze(state), content: ctx.content, ...(shell ? { shell } : {}) };
    const passes: PassResult[] = [];
    const passA = await this.runPass(shell ? policies.filter((p) => !p.shellAware) : policies, base, failClosed);
    passes.push(passA);
    if (!passA.deny && !passA.failClosed && shell) {
      const aware = policies.filter((p) => p.shellAware);
      for (const [index, s] of shell.segments.entries()) {
        const part: ShellPart = { index, text: s.argv.join(' '), argv: s.argv, operator: s.operator, category: s.category, flags: s.flags };
        const r = await this.runPass(aware, { ...base, shellPart: part }, failClosed);
        passes.push(r);
        if (r.deny || r.failClosed) break;
      }
    }
    const errors = passes.flatMap((p) => p.errors);
    const labelsOf = (hits: Hit[]) => [...new Set(hits.flatMap((h) => h.outcome.labels ?? []))];
    const compound = shell?.compound ? ['shell:compound'] : [];
    const withShell = shell ? { shell } : {};

    const fc = passes.find((p) => p.failClosed)?.failClosed;
    if (fc) return this.finish(phase, ctx, state, hold, { verdict: 'deny', decidedBy: 'system', deciding: [fc.policyId], reason: `policy ${fc.policyId} failed in fail-closed phase ${phase}: ${fc.message}`, labels: ['policy:error', ...compound], updates: [], content: ctx.content, errors: [...errors, fc], ...withShell });
    const denyHit = passes.find((p) => p.deny)?.deny;
    if (denyHit) return this.finish(phase, ctx, state, hold, { verdict: 'deny', decidedBy: denyHit.outcome.decidedBy ?? 'rule', deciding: [denyHit.policy.id], reason: denyHit.outcome.reason, labels: [...new Set([...(denyHit.outcome.labels ?? []), ...compound])], updates: denyHit.outcome.stateUpdates ?? [], content: ctx.content, errors, ...withShell });

    const hits = passes.flatMap((p) => p.hits);
    const content = passA.content;
    const updates = hits.flatMap((h) => h.outcome.stateUpdates ?? []);
    const decidedByOf = (hs: Hit[]): DecidedBy => (hs.some((h) => (h.outcome.decidedBy ?? 'rule') === 'rule') ? 'rule' : (hs[0]?.outcome.decidedBy ?? 'rule'));
    const common = { content, errors, updates, ...withShell };
    const pick = (v: PolicyVerdict) => hits.filter((h) => h.outcome.verdict === v);
    const asks = pick('ask');
    if (asks.length) return this.finish(phase, ctx, state, hold, { verdict: 'ask', decidedBy: decidedByOf(asks), deciding: [...new Set(asks.map((h) => h.policy.id))], reason: asks.map((h) => h.outcome.reason).join('; '), labels: [...labelsOf(hits), ...compound], ...common });
    if (this.o.compoundCommandFloor === 'ask' && shell?.compound) return this.finish(phase, ctx, state, hold, { verdict: 'ask', decidedBy: 'rule', deciding: ['engine.compound-floor'], reason: 'compound shell commands require approval (compound floor)', labels: [...labelsOf(hits), ...compound], ...common });
    const transforms = pick('transform');
    if (transforms.length) return this.finish(phase, ctx, state, hold, { verdict: 'transform', decidedBy: decidedByOf(transforms), deciding: [...new Set(transforms.map((h) => h.policy.id))], reason: transforms.map((h) => h.outcome.reason).join('; '), labels: [...labelsOf(hits), ...compound], ...common });
    const allows = pick('allow');
    if (allows.length) return this.finish(phase, ctx, state, hold, { verdict: 'allow', decidedBy: decidedByOf(allows), deciding: [...new Set(allows.map((h) => h.policy.id))], reason: allows.map((h) => h.outcome.reason).join('; '), labels: [...labelsOf(hits), ...compound], ...common });
    const dv = this.o.defaultVerdict ?? 'allow';
    return this.finish(phase, ctx, state, hold, { verdict: dv, decidedBy: 'system', deciding: [], reason: `no applicable policy; default ${dv}`, labels: compound, ...common });
  }

  /** Approved ⇒ held updates committed; rejected ⇒ discarded (no trace). A human decision is logged either way. */
  async resolveAsk(tenantId: string, decisionId: string, approved: boolean, approver = 'human'): Promise<{ resolved: boolean; decision?: PolicyDecision; state?: SessionState }> {
    const held = await this.stateStore.takeHeld(tenantId, decisionId);
    if (!held) return { resolved: false };
    const state = approved ? await this.stateStore.apply(tenantId, held.sessionId, held.updates) : await this.stateStore.get(tenantId, held.sessionId);
    const original = await this.decisionLog.get(tenantId, decisionId);
    const rec: PolicyDecision = {
      decisionId: newId('pd'), tenantId, sessionId: held.sessionId, phase: original?.phase ?? 'TOOL_CALL', actor: approver, resource: original?.resource ?? '', action: original?.action ?? '',
      verdict: approved ? 'allow' : 'deny', decidedBy: 'human', decidingPolicies: [`ask:${decisionId}`], policyBundleVersion: this.bundleVersion,
      reason: `ask ${decisionId} ${approved ? 'approved' : 'rejected'} by ${approver}`, labels: ['ask:resolution'], riskScore: state.riskScore, createdAt: this.clock.now().toISOString(),
    };
    await this.decisionLog.record(rec);
    return { resolved: true, decision: rec, state };
  }

  private async runPass(policies: Policy[], input: PolicyInput, failClosed: boolean): Promise<PassResult> {
    const res: PassResult = { hits: [], content: input.content, errors: [] };
    for (const policy of policies) {
      let outcome: PolicyOutcome | null;
      try {
        outcome = await withTimeout((async () => policy.evaluate({ ...input, content: res.content }))(), policy.timeoutMs ?? this.o.policyTimeoutMs ?? 250);
        if (outcome) validateOutcome(outcome);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (failClosed) { res.failClosed = { policyId: policy.id, message }; return res; }
        res.errors.push({ policyId: policy.id, message });
        this.o.logger?.warn('policy error (fail-open)', { policyId: policy.id, phase: input.phase, message });
        continue;
      }
      if (!outcome) continue;
      const hit = { policy, outcome };
      if (outcome.verdict === 'deny') { res.deny = hit; return res; }
      if (outcome.verdict === 'transform') res.content = outcome.transformed;
      res.hits.push(hit);
    }
    return res;
  }

  private async finish(phase: PolicyPhase, ctx: PolicyContext, state: SessionState, hold: boolean, r: Final): Promise<PolicyEvaluation> {
    const decisionId = newId('pd');
    let finalState = state;
    let held = false;
    if (r.verdict === 'deny') {
      finalState = await this.stateStore.apply(ctx.tenantId, ctx.sessionId, [...r.updates, { op: 'incr', counter: 'denials', by: 1 }, { op: 'risk', delta: this.o.denialRisk ?? 10, reason: 'policy denial' }]);
    } else if (r.verdict === 'ask') {
      if (hold) {
        await this.stateStore.hold({ decisionId, tenantId: ctx.tenantId, sessionId: ctx.sessionId, updates: r.updates });
        held = true;
      }
      finalState = applyStateUpdates(state, r.updates); // projected, not committed
    } else if (r.updates.length) {
      finalState = await this.stateStore.apply(ctx.tenantId, ctx.sessionId, r.updates);
    }
    const decision: PolicyDecision = {
      decisionId, tenantId: ctx.tenantId, sessionId: ctx.sessionId, phase, actor: ctx.actor, resource: ctx.resource, action: ctx.action,
      verdict: r.verdict, decidedBy: r.decidedBy, decidingPolicies: r.deciding, policyBundleVersion: this.bundleVersion,
      reason: r.reason, labels: [...new Set(r.labels)].sort(), riskScore: finalState.riskScore, createdAt: this.clock.now().toISOString(),
    };
    if (r.content !== ctx.content) decision.transformed = r.content;
    await this.decisionLog.record(decision);
    return { verdict: r.verdict, decision, content: r.verdict === 'deny' ? ctx.content : r.content, held, errors: r.errors, ...(r.shell ? { shell: r.shell } : {}) };
  }
}
