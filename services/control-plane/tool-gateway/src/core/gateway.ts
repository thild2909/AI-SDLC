/**
 * Universal Tool Gateway engine — docs/03 §12.2 call flow:
 *   route capability (progressive toolsets) → idempotency replay → validate input → Policy TOOL_CALL → ownership guard
 *   → resource governor → idempotency claim (fencing) → backend router (skip paused / unhealthy / lower posture)
 *   under ONE global deadline → envelope {ok, items, attempts[], error{code,message,hint}} → trust tag → nonce envelope
 *   → secret redaction → response budget → ownership record → audit / complete claim.
 *
 * Invariants (tested):
 *  - policy deny ⇒ POLICY_DENY, ask ⇒ APPROVAL_REQUIRED (unless a valid single-use approved decision id is presented);
 *    NO backend is attempted; enforcer failure ⇒ POLICY_DENY (fail-closed);
 *  - FINAL / NO_FALLBACK codes stop the chain — a permission denial is never "routed around";
 *  - fallback only on transient codes and only to backends with posture ≥ the primary's (and ≥ ctx.minPosture);
 *  - retries (exp. backoff + jitter) only for retryable codes the ToolSpec opted into;
 *  - a TIMEOUT of a non-idempotent side-effecting call is never retried nor re-sent elsewhere;
 *  - a pending idempotency claim of a non-idempotent write is never blindly re-executed (CONFLICT → Reconcile).
 */
import { createHash } from 'node:crypto';
import { ulid } from 'ulid';
import { CircuitBreaker } from './circuit-breaker.js';
import { realSleep, systemClock, type Clock, type Sleep } from './clock.js';
import {
  classifyError, FALLBACK_ELIGIBLE_CODES, FINAL_CODES, GatewayError, NO_FALLBACK_CODES, RETRYABLE_CODES, sanitizeMessage, type ErrorCode,
} from './errors.js';
import { InMemoryGovernor, type ResourceGovernor, type Slot } from './governor.js';
import { fingerprintOf, HealthMonitor } from './health.js';
import { hintFor } from './hints.js';
import { InMemoryInvocationStore, type InvocationRecord, type InvocationStore } from './invocations.js';
import {
  applyResponseBudget, byteLength, DEFAULT_MAX_RESPONSE_BYTES, defaultNonce, InMemoryOutputStore, loginWallCheck, neutralizeDeep, toItemObjects, trustFor,
  wrapUntrusted, type OutputStore,
} from './output.js';
import { OwnershipLedger } from './ownership.js';
import { DEFAULT_INJECTION_THRESHOLD, injectionWarning, screenToolResult, type InjectionScreening } from './injection.js';
import { localScanner, redactDeep, type GatewayEventSink, type PolicyEnforcer, type PolicyTokenVerifier, type SecretScanner } from './ports.js';
import { CapabilityRouter, ToolRegistry } from './registry.js';
import { SpanStatusCode } from '@opentelemetry/api';
import { clean, withSpan } from '../telemetry.js';
import type {
  BackendInvocationContext, BackendTrust, GatewayEnvelope, SufficiencyCheck, ToolAttempt, ToolBackend, ToolCallContext, ToolSpec, TrustLevel,
} from './types.js';

export interface BackoffOptions { baseMs: number; maxMs: number }

export interface GatewayObserver {
  onEnvelope?(env: GatewayEnvelope, tool: ToolSpec | undefined): void;
  onAttempt?(a: ToolAttempt, tool: ToolSpec): void;
  onWarning?(msg: string, meta?: Record<string, unknown>): void;
  /** A result was flagged by the prompt-injection screen (after the TOOL_RESULT policy). */
  onResultFlagged?(env: GatewayEnvelope, tool: ToolSpec): void;
}

/** Per-tenant runtime tools (e.g. MCP servers a tenant registered in Administration → Integrations). */
export interface TenantToolProvider { tools(tenantId: string): Promise<ToolSpec[]> }

export interface ToolGatewayOptions {
  registry?: ToolRegistry;
  backends?: ToolBackend[];
  policy?: PolicyEnforcer;
  policyTokens?: PolicyTokenVerifier;
  breaker?: CircuitBreaker;
  health?: HealthMonitor;
  governor?: ResourceGovernor;
  invocations?: InvocationStore;
  outputStore?: OutputStore;
  ownership?: OwnershipLedger;
  scanner?: SecretScanner;
  clock?: Clock;
  sleep?: Sleep;
  /** Uniform [0,1) source for jitter. */
  random?: () => number;
  nonce?: () => string;
  newId?: () => string;
  backoff?: Partial<BackoffOptions>;
  /** Default total deadline for a backend chain (ms). Default: 2 × tool.timeoutMs. */
  chainDeadlineMs?: number;
  /** Response budget in bytes (CA5: 80 KB). */
  maxResponseBytes?: number;
  sufficiencyChecks?: SufficiencyCheck[];
  /** Skip backends whose fresh health evidence is failing. Default true. */
  respectHealth?: boolean;
  governorMaxWaitMs?: number;
  observer?: GatewayObserver;
  /** Audit events (tool.result_flagged) → platform EventService. */
  events?: GatewayEventSink;
  /** Prompt-injection screening of every result (default enabled, threshold 3). */
  injection?: { enabled?: boolean; threshold?: number };
}

interface CallBase {
  invocationId: string;
  capability: string;
  toolId: string;
  attempts: ToolAttempt[];
  elapsed: () => number;
  ctx: ToolCallContext;
  tool?: ToolSpec;
  inputHash?: string;
  policyDecisionId?: string;
  autoEnabled: string[];
  /** Set once the idempotency key is claimed: the result completes the claim. */
  claimed?: boolean;
  /** The backend succeeded but the PDP withheld the (flagged) result: the side effect happened, keep the claim. */
  resultWithheld?: boolean;
}

export const hashArgs = (v: unknown): string => createHash('sha256').update(canonicalJson(v)).digest('hex');
function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
}

/** `system:<service>` — a platform service (orchestrator/platform), never an agent (`agent:<role>:<run>`). */
export const isSystemPrincipal = (p: string | undefined) => !!p && /^system:[a-z0-9_.-]+$/.test(p);
const isIdempotent = (tool: ToolSpec) => tool.sideEffectClass === 'SE0' || tool.effects.includes('idempotent');
/** SE2+ writes that are not idempotent are only safe with replay/claim/fencing, i.e. with an idempotency key. */
const needsIdempotencyKey = (tool: ToolSpec) => !isIdempotent(tool) && ['SE2', 'SE3', 'SE4'].includes(tool.sideEffectClass);

export class ToolGateway {
  readonly registry: ToolRegistry;
  readonly router: CapabilityRouter;
  readonly breaker: CircuitBreaker;
  readonly health: HealthMonitor | undefined;
  readonly governor: ResourceGovernor;
  readonly invocations: InvocationStore;
  readonly outputStore: OutputStore;
  readonly ownership: OwnershipLedger;
  private readonly backends = new Map<string, ToolBackend>();
  private readonly policy: PolicyEnforcer | undefined;
  private readonly policyTokens: PolicyTokenVerifier | undefined;
  private readonly scanner: SecretScanner;
  private readonly clock: Clock;
  private readonly sleep: Sleep;
  private readonly random: () => number;
  private readonly nonce: () => string;
  private readonly newId: () => string;
  private readonly backoff: BackoffOptions;
  private readonly chainDeadlineMs: number | undefined;
  private readonly maxResponseBytes: number;
  private readonly sufficiency: SufficiencyCheck[];
  private readonly respectHealth: boolean;
  private readonly governorMaxWaitMs: number | undefined;
  private readonly observer: GatewayObserver;
  private readonly events: GatewayEventSink | undefined;
  private readonly injection: { enabled: boolean; threshold: number };
  /** Tools registered per tenant at runtime (tenant MCP servers); looked up after the global registry. */
  private tenantTools: TenantToolProvider | undefined;

  constructor(opts: ToolGatewayOptions = {}) {
    this.events = opts.events;
    this.injection = { enabled: opts.injection?.enabled ?? true, threshold: opts.injection?.threshold ?? DEFAULT_INJECTION_THRESHOLD };
    this.registry = opts.registry ?? new ToolRegistry();
    this.router = new CapabilityRouter(this.registry);
    this.clock = opts.clock ?? systemClock;
    this.sleep = opts.sleep ?? realSleep;
    this.breaker = opts.breaker ?? new CircuitBreaker({ clock: this.clock });
    this.health = opts.health;
    this.governor = opts.governor ?? new InMemoryGovernor({ clock: this.clock, sleep: this.sleep });
    this.invocations = opts.invocations ?? new InMemoryInvocationStore();
    this.outputStore = opts.outputStore ?? new InMemoryOutputStore();
    this.ownership = opts.ownership ?? new OwnershipLedger(undefined, this.clock);
    this.policy = opts.policy;
    this.policyTokens = opts.policyTokens;
    this.scanner = opts.scanner ?? localScanner;
    this.random = opts.random ?? Math.random;
    this.nonce = opts.nonce ?? defaultNonce;
    this.newId = opts.newId ?? (() => `inv_${ulid().toLowerCase()}`);
    this.backoff = { baseMs: 200, maxMs: 5_000, ...(opts.backoff ?? {}) };
    this.chainDeadlineMs = opts.chainDeadlineMs;
    this.maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.sufficiency = opts.sufficiencyChecks ?? [loginWallCheck];
    this.respectHealth = opts.respectHealth ?? true;
    this.governorMaxWaitMs = opts.governorMaxWaitMs;
    this.observer = opts.observer ?? {};
    for (const b of opts.backends ?? []) this.registerBackend(b);
  }

  registerBackend(b: ToolBackend): void {
    if (this.backends.has(b.id)) throw new Error(`backend ${b.id} already registered`);
    this.backends.set(b.id, b);
  }
  unregisterBackend(id: string): boolean { return this.backends.delete(id); }
  backend(id: string): ToolBackend | undefined { return this.backends.get(id); }
  backendMap(): ReadonlyMap<string, ToolBackend> { return this.backends; }

  /** Exponential backoff with jitter in [0.5, 1.0] × base·2^attempt, capped. */
  backoffDelay(attempt: number): number {
    const raw = Math.min(this.backoff.baseMs * 2 ** attempt, this.backoff.maxMs);
    return Math.round(raw * (0.5 + 0.5 * this.random()));
  }

  /** Offline configuration check (never calls a backend). */
  async doctor() {
    const monitor = this.health ?? new HealthMonitor({ clock: this.clock });
    return monitor.doctor(this.registry.all(), this.backends);
  }

  /** Live health checks for every backend with a live test. */
  async checkHealth() {
    if (!this.health) return [];
    const out = [];
    for (const b of this.backends.values()) out.push({ backend: b.id, ...(await this.health.check(b)) });
    return out;
  }

  /**
   * Health of one backend for the registry view (console): status from the Health Monitor (healthy | unhealthy | stale |
   * unknown — evidence, not a boolean) + the latest evidence. `kind`: mcp (MCP server), connector or builtin.
   */
  async backendHealth(backendId: string): Promise<{ backend: string; status: string; checkedAt?: string; errorCode?: string; detail?: string; itemCount: number; kind: 'mcp' | 'connector' | 'builtin' }> {
    const kind = backendId.startsWith('mcp_') ? 'mcp' : /^(github|jira|ci|playwright|web|http)/.test(backendId) ? 'connector' : 'builtin';
    const b = this.backends.get(backendId);
    if (!b) return { backend: backendId, status: 'missing', itemCount: 0, kind };
    if (!this.health) return { backend: backendId, status: 'unknown', itemCount: 0, kind };
    const status = await this.health.status(backendId, fingerprintOf(b));
    const e = await this.health.store.latest(this.health.tenantId, backendId);
    return {
      backend: backendId, status, itemCount: e?.itemCount ?? 0, kind,
      ...(e ? { checkedAt: e.at } : {}), ...(e?.errorCode ? { errorCode: e.errorCode } : {}), ...(e?.detail ? { detail: e.detail.slice(0, 300) } : {}),
    };
  }

  setTenantTools(p: TenantToolProvider | undefined): void { this.tenantTools = p; }

  /** Tenant tools (never throws: a broken tenant server only hides its own tools). */
  private async tenantToolList(tenantId: string): Promise<ToolSpec[]> {
    if (!this.tenantTools) return [];
    try { return await this.tenantTools.tools(tenantId); } catch { return []; }
  }

  /** {@link catalog} plus the tenant's runtime tools (same progressive-toolset rules). */
  async catalogFor(tenantId: string, taskId: string | undefined, enabledToolsets: readonly string[] = []) {
    const base = this.catalog(tenantId, taskId, enabledToolsets);
    const extra = await this.tenantToolList(tenantId);
    if (!extra.length) return base;
    const enabled = this.router.enabledFor(tenantId, taskId, enabledToolsets);
    const hidden = new Set(base.hiddenToolsets);
    for (const t of extra) if (!enabled.has(t.toolset)) hidden.add(t.toolset);
    return { tools: [...base.tools, ...extra.filter((t) => enabled.has(t.toolset))], hiddenToolsets: [...hidden] };
  }

  /** Catalog for an agent: core + enabled toolsets (incl. auto-enabled for the task), core first; hidden toolsets listed. */
  catalog(tenantId: string, taskId: string | undefined, enabledToolsets: readonly string[] = []) {
    const enabled = this.router.enabledFor(tenantId, taskId, enabledToolsets);
    return { tools: this.registry.listVisible(enabled), hiddenToolsets: this.registry.hiddenToolsets(enabled) };
  }

  /** Read the recorded envelope for an idempotency key (after a crash). */
  async reconcile(tenantId: string, idempotencyKey: string): Promise<GatewayEnvelope> {
    const rec = idempotencyKey ? await this.invocations.findByKey(tenantId, idempotencyKey) : undefined;
    const bare = (code: ErrorCode, message: string, r?: InvocationRecord): GatewayEnvelope => ({
      schemaVersion: 1, ok: false, capability: r?.capability ?? '', toolId: r?.toolId ?? '', items: [], trust: 'system', attempts: r?.attempts ?? [], elapsedMs: 0,
      invocationId: r?.invocationId ?? '', error: { code, message, hint: hintFor(code), retryable: RETRYABLE_CODES.has(code) },
    });
    if (!rec) return bare('NOT_FOUND', `no invocation recorded for idempotency key '${idempotencyKey}'`);
    if (rec.status === 'completed' && rec.envelope) return { ...rec.envelope, replayed: true };
    const known = this.registry.get(rec.toolId);
    const idem = known ? isIdempotent(known) : rec.sideEffectClass === 'SE0';
    return bare('CONFLICT', `invocation ${rec.invocationId} for this key is pending (in flight, or the gateway crashed before recording the outcome); `
      + `${idem ? 'safe to re-invoke with a higher fencing token' : 'the side effect may have happened — verify the target state before re-invoking'}`, rec);
  }

  /**
   * Traced entry (span `tool_gateway.invoke`): capability, tool id, backend, side-effect class, outcome, injection flag,
   * latency, attempts — never the arguments, the result items or error messages.
   */
  invoke(capability: string, rawArgs: Record<string, unknown>, ctx: ToolCallContext, opts: { toolId?: string } = {}): Promise<GatewayEnvelope> {
    const t0 = performance.now();
    return withSpan('tool_gateway.invoke', {
      'msn.tool.capability': capability, 'msn.tool.requested_id': opts.toolId, 'msn.tenant_id': ctx.tenantId, 'msn.task_id': ctx.taskId,
      'msn.agent_run_id': ctx.agentRunId, 'msn.tool.idempotent_key_present': !!ctx.idempotencyKey,
    }, async (span) => {
      const env = await this.invokeUntraced(capability, rawArgs, ctx, opts);
      const se = env.toolId ? this.registry.get(env.toolId)?.sideEffectClass : undefined;
      span.setAttributes(clean({
        'msn.tool.id': env.toolId || undefined, 'msn.tool.backend': env.backend, 'msn.tool.side_effect_class': se,
        'msn.tool.outcome': env.ok ? 'ok' : (env.error?.code ?? 'error'), 'msn.tool.ok': env.ok, 'msn.tool.error_code': env.error?.code, 'msn.tool.retryable': env.error?.retryable,
        'msn.tool.injection_flagged': !!env.untrusted || !!env.injection, 'msn.tool.injection_severity': env.injection?.severity,
        'msn.tool.trust': env.trust, 'msn.tool.attempts': env.attempts.length, 'msn.tool.replayed': !!env.replayed, 'msn.tool.items': env.items.length,
        'msn.tool.latency_ms': env.elapsedMs, 'msn.tool.wall_ms': Math.round(performance.now() - t0), 'msn.tool.invocation_id': env.invocationId, 'msn.policy.decision_id': env.policyDecisionId,
      }));
      if (!env.ok) span.setStatus({ code: SpanStatusCode.ERROR, message: env.error?.code ?? 'error' });
      return env;
    });
  }

  private async invokeUntraced(capability: string, rawArgs: Record<string, unknown>, ctx: ToolCallContext, opts: { toolId?: string }): Promise<GatewayEnvelope> {
    const startedAt = this.clock.now().getTime();
    const base: CallBase = {
      invocationId: this.newId(), capability, toolId: opts.toolId ?? '', attempts: [], elapsed: () => this.clock.now().getTime() - startedAt, ctx, autoEnabled: [],
    };

    // ---- resolve tool (progressive toolsets: calling a hidden capability auto-enables its toolset)
    let tool: ToolSpec | undefined;
    if (opts.toolId) {
      tool = this.registry.get(opts.toolId);
      if (tool && tool.capability !== capability) tool = undefined;
      if (tool) this.router.enable(ctx.tenantId, ctx.taskId, [tool.toolset]);
    } else {
      const r = this.router.route(capability, ctx.tenantId, ctx.taskId, ctx.enabledToolsets ?? []);
      tool = r.tool;
      base.autoEnabled = r.autoEnabled;
    }
    if (!tool && this.tenantTools) {
      // tenant runtime tools: calling one auto-enables its toolset for the task (like any hidden toolset)
      const extra = await this.tenantToolList(ctx.tenantId);
      tool = extra.find((t) => t.capability === capability && (!opts.toolId || t.toolId === opts.toolId));
      if (tool) { this.router.enable(ctx.tenantId, ctx.taskId, [tool.toolset]); if (!opts.toolId) base.autoEnabled = [tool.toolset]; }
    }
    if (!tool) return this.fail(base, 'NOT_FOUND', `no tool provides capability '${capability}'`);
    // system-only tools (e.g. the work item result PR): platform services only, never an agent
    if (tool.callers === 'system' && !isSystemPrincipal(ctx.principal)) {
      return this.fail(base, 'PERMISSION_DENIED', `capability '${capability}' is reserved for platform services (system principal)`);
    }
    base.tool = tool;
    base.toolId = tool.toolId;
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : undefined;
    base.inputHash = hashArgs(args ?? null);

    // ---- idempotency replay (before anything else: a completed call is never re-authorized nor re-executed)
    let takeOverFrom: number | undefined;
    if (ctx.idempotencyKey) {
      const existing = await this.invocations.findByKey(ctx.tenantId, ctx.idempotencyKey);
      if (existing) {
        const r = this.onExisting(base, tool, existing);
        if ('envelope' in r) return r.envelope;
        takeOverFrom = r.takeOverFrom;
      }
    }

    // ---- validate before any side effect
    if (!args) return this.fail(base, 'BAD_INPUT', 'args must be an object');
    const v = tool.input.validate(args);
    if (!v.ok) return this.fail(base, 'BAD_INPUT', `invalid input: ${v.errors.slice(0, 5).join('; ')}`);
    let callArgs = v.value;

    // ---- policy (TOOL_CALL is fail-closed)
    if (this.policy) {
      let res;
      try {
        res = await this.policy.evaluate({ phase: 'TOOL_CALL', tool, args: callArgs, ctx });
      } catch (e) {
        return this.fail(base, 'POLICY_DENY', `policy evaluation failed (fail-closed): ${sanitizeMessage((e as Error).message ?? String(e))}`);
      }
      if (res.decisionId) base.policyDecisionId = res.decisionId;
      if (res.verdict === 'deny') return this.fail(base, 'POLICY_DENY', `denied by policy: ${res.reason}`);
      if (res.verdict === 'ask') {
        const token = ctx.policyDecisionId;
        if (!token || !this.policyTokens) {
          return this.fail(base, 'APPROVAL_REQUIRED', `approval required: ${res.reason}${res.decisionId ? ` (decision ${res.decisionId})` : ''}`);
        }
        let consumed: { ok: boolean; reason: string };
        try {
          consumed = await this.policyTokens.consume({ tenantId: ctx.tenantId, decisionId: token, toolId: tool.toolId, capability: tool.capability, ...(ctx.taskId ? { taskId: ctx.taskId } : {}) });
        } catch (e) {
          consumed = { ok: false, reason: `token verification failed (fail-closed): ${sanitizeMessage((e as Error).message)}` };
        }
        if (!consumed.ok) return this.fail(base, 'APPROVAL_REQUIRED', `approval required: ${res.reason}; presented decision '${token}' rejected: ${consumed.reason}`);
        base.policyDecisionId = token;
      }
      if (res.verdict === 'transform') {
        if (!res.args) return this.fail(base, 'POLICY_DENY', 'policy transform without rewritten args (fail-closed)');
        const tv = tool.input.validate(res.args);
        if (!tv.ok) return this.fail(base, 'POLICY_DENY', 'policy transform produced invalid input');
        callArgs = tv.value;
      }
    }

    // ---- ownership guard: mutate only what this task created
    if (tool.ownership?.requires) {
      const ref = tool.ownership.requires.ref(callArgs);
      if (ref === undefined) return this.fail(base, 'BAD_INPUT', `cannot derive ${tool.ownership.requires.kind} reference from args`);
      try {
        await this.ownership.assertOwned(ctx.tenantId, tool.ownership.requires.kind, ref, ctx.taskId);
      } catch (e) {
        const c = classifyError(e);
        return this.fail(base, c.code, c.message);
      }
    }

    // ---- non-idempotent SE2+ writes run only under replay/claim/fencing (idempotency key)
    if (!ctx.idempotencyKey && needsIdempotencyKey(tool)) {
      return this.fail(base, 'BAD_INPUT', `${tool.sideEffectClass} tool '${tool.toolId}' is not idempotent: an idempotency_key (+ fencing_token) is required`);
    }

    // ---- resource governor (waiting counts against the global deadline)
    const deadlineAt = startedAt + (ctx.deadlineMs ?? this.chainDeadlineMs ?? tool.timeoutMs * 2);
    let slot: Slot;
    try {
      const remaining = Math.max(0, deadlineAt - this.clock.now().getTime());
      const maxWaitMs = Math.min(this.governorMaxWaitMs ?? Number.MAX_SAFE_INTEGER, remaining);
      slot = await this.governor.acquire(ctx.tenantId, ctx.resource ?? tool.toolId, { maxWaitMs });
    } catch (e) {
      const c = classifyError(e);
      return this.fail(base, c.code === 'BUSY' ? 'BUSY' : 'INTERNAL', c.message);
    }

    try {
      // ---- idempotency claim (fencing)
      if (ctx.idempotencyKey) {
        const fencing = ctx.fencingToken ?? 0;
        if (takeOverFrom !== undefined) {
          if (!(await this.invocations.takeOver(ctx.tenantId, ctx.idempotencyKey, takeOverFrom, fencing, base.invocationId))) {
            return this.conflictFromStore(base, tool);
          }
        } else {
          const claim = await this.invocations.claim({ ...this.recordOf(base, tool, { status: 'pending', ok: false, trust: 'system', itemCount: 0 }), idempotencyKey: ctx.idempotencyKey });
          if (claim.kind === 'exists') {
            const r = this.onExisting(base, tool, claim.record);
            if ('envelope' in r) return r.envelope;
            return this.fail(base, 'CONFLICT', 'concurrent invocation with the same idempotency key');
          }
        }
        base.claimed = true;
      }
      return await this.runChain(tool, callArgs, base, deadlineAt);
    } finally {
      await slot.release();
    }
  }

  /** Decide what to do with an existing record for the same idempotency key. */
  private onExisting(base: CallBase, tool: ToolSpec, existing: InvocationRecord): { envelope: Promise<GatewayEnvelope> } | { takeOverFrom: number } {
    const token = base.ctx.fencingToken ?? 0;
    if (token < existing.fencingToken) {
      return { envelope: this.fail(base, 'STALE_FENCING_TOKEN', `fencing token ${token} < recorded ${existing.fencingToken} for this idempotency key`, { audit: false }) };
    }
    if (existing.inputHash !== base.inputHash || existing.toolId !== tool.toolId) {
      return { envelope: this.fail(base, 'CONFLICT', 'idempotency key reused with different tool or arguments', { audit: false }) };
    }
    if (existing.status === 'completed' && existing.envelope) {
      const env: GatewayEnvelope = { ...existing.envelope, replayed: true };
      this.observer.onEnvelope?.(env, tool);
      return { envelope: Promise.resolve(env) };
    }
    // pending: in flight, or the previous holder crashed before recording the outcome
    if (token > existing.fencingToken && isIdempotent(tool)) return { takeOverFrom: existing.fencingToken };
    return {
      envelope: this.fail(base, 'CONFLICT', token > existing.fencingToken
        ? `previous attempt (invocation ${existing.invocationId}) of non-idempotent ${tool.sideEffectClass} tool has an unknown outcome; verify the target state (Reconcile) instead of re-executing`
        : `invocation ${existing.invocationId} with this idempotency key is already in flight`, { audit: false }),
    };
  }

  private async conflictFromStore(base: CallBase, tool: ToolSpec): Promise<GatewayEnvelope> {
    const latest = base.ctx.idempotencyKey ? await this.invocations.findByKey(base.ctx.tenantId, base.ctx.idempotencyKey) : undefined;
    if (latest) {
      const r = this.onExisting(base, tool, latest);
      if ('envelope' in r) return r.envelope;
    }
    return this.fail(base, 'CONFLICT', 'lost the race to take over the idempotency claim', { audit: false });
  }

  private async runChain(tool: ToolSpec, args: Record<string, unknown>, base: CallBase, deadlineAt: number): Promise<GatewayEnvelope> {
    const { ctx, attempts } = base;
    const baseline = Math.max(tool.backends[0]!.posture, ctx.minPosture ?? 0);
    const nonIdempotentWrite = !isIdempotent(tool);
    let last: { code: ErrorCode; message: string } | undefined;
    const push = (a: ToolAttempt) => { attempts.push(a); this.observer.onAttempt?.(a, tool); };

    for (const spec of tool.backends) {
      if (spec.posture < baseline) { push({ backend: spec.id, ok: false, elapsedMs: 0, skipped: 'posture' }); continue; }
      const backend = this.backends.get(spec.id);
      if (!backend) {
        push({ backend: spec.id, ok: false, elapsedMs: 0, skipped: 'unregistered' });
        continue;
      }
      const fp = fingerprintOf(backend);
      if (this.health && this.respectHealth) {
        let st: string = 'unknown';
        try { st = await this.health.status(spec.id, fp); } catch (e) { this.observer.onWarning?.('health status lookup failed', { backend: spec.id, error: String(e) }); }
        if (st === 'unhealthy') { push({ backend: spec.id, ok: false, elapsedMs: 0, skipped: 'unhealthy' }); continue; }
      }
      const scope = backend.breakerScope?.(args);
      const bkey = scope ? `${spec.id}:${scope}` : spec.id;
      const gate = this.breaker.acquire(bkey, fp);
      if (!gate.allowed) { push({ backend: spec.id, ok: false, elapsedMs: 0, skipped: 'paused' }); continue; }

      // The breaker is settled once per backend (after its retries), so retries are not blocked by our own pause.
      let backendErr: { code: ErrorCode; message: string } | undefined;
      const settle = () => {
        if (!backendErr) this.breaker.cancelProbe(bkey);
        else if (this.breaker.pauses(backendErr.code)) this.breaker.onFailure(bkey, backendErr.code, fp);
        else this.breaker.onSuccess(bkey); // the backend answered; a semantic error says nothing about its health
      };
      const maxRetries = gate.probe ? 0 : tool.retry.max; // a half-open probe is a single attempt
      for (let attempt = 0; ; attempt++) {
        const remaining = deadlineAt - this.clock.now().getTime();
        if (remaining <= 0) {
          settle();
          return this.fail(base, 'TIMEOUT', `global deadline exceeded after ${attempts.length} attempt(s)${last ? `; last: ${last.message}` : ''}`);
        }
        const t0 = this.clock.now().getTime();
        const timeoutMs = Math.min(tool.timeoutMs, remaining);
        const ac = new AbortController();
        const bctx: BackendInvocationContext = {
          tenantId: ctx.tenantId, toolId: tool.toolId, capability: tool.capability, backendId: spec.id, attempt, deadlineAt, timeoutMs, signal: ac.signal,
          ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
        };
        let items: unknown[] | undefined;
        let err: { code: ErrorCode; message: string } | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const r = await Promise.race([
            backend.invoke(args, bctx),
            new Promise<never>((_, rej) => { timer = setTimeout(() => { ac.abort(); rej(new GatewayError('TIMEOUT', `backend ${spec.id} exceeded ${timeoutMs}ms`)); }, timeoutMs); }),
          ]);
          if (!Array.isArray(r)) err = { code: 'INTERNAL', message: `backend ${spec.id} returned a non-array result` };
          else items = r;
        } catch (e) {
          err = classifyError(e);
        } finally {
          clearTimeout(timer);
        }
        if (items) {
          for (const check of this.sufficiency) {
            const verdict = check(items, { tool, backendId: spec.id });
            if (!verdict.ok) { err = { code: verdict.code, message: `insufficient content from ${spec.id}: ${verdict.reason}` }; items = undefined; break; }
          }
        }
        const elapsedMs = this.clock.now().getTime() - t0;
        if (items) {
          this.breaker.onSuccess(bkey);
          push({ backend: spec.id, ok: true, elapsedMs });
          return this.succeed(base, tool, args, spec.id, spec.trust, items);
        }
        const e = err!;
        last = e;
        backendErr = e;
        push({ backend: spec.id, ok: false, code: e.code, elapsedMs });
        if (NO_FALLBACK_CODES.has(e.code) || FINAL_CODES.has(e.code) || !FALLBACK_ELIGIBLE_CODES.has(e.code)) {
          settle();
          return this.fail(base, e.code, e.message, { backend: spec.id });
        }
        if (e.code === 'TIMEOUT' && nonIdempotentWrite) {
          settle();
          return this.fail(base, 'TIMEOUT', `${e.message}; ${tool.sideEffectClass} non-idempotent call may have taken effect — not retried or re-sent`, { backend: spec.id });
        }
        const canRetry = RETRYABLE_CODES.has(e.code) && tool.retry.on.includes(e.code) && attempt < maxRetries;
        if (!canRetry) break; // fall back to the next backend
        const delay = this.backoffDelay(attempt);
        if (this.clock.now().getTime() + delay >= deadlineAt) break;
        await this.sleep(delay);
      }
      settle();
    }
    if (last) return this.fail(base, last.code, `all backends failed; last: ${last.message}`);
    return this.fail(base, 'UPSTREAM_BROKEN', 'no eligible backend (all paused, unhealthy, unregistered or below required posture)');
  }

  private async succeed(base: CallBase, tool: ToolSpec, args: Record<string, unknown>, backendId: string, backendTrust: BackendTrust, rawItems: unknown[]): Promise<GatewayEnvelope> {
    let trust: TrustLevel = trustFor(tool, backendTrust);
    let items = toItemObjects(rawItems);
    // ---- prompt-injection screen over EVERY result (raw text, before neutralisation hides markers)
    const screening = this.injection.enabled ? screenToolResult(items, { threshold: this.injection.threshold }) : undefined;
    const flagged = !!screening?.flagged;
    if (flagged) trust = 'untrusted'; // a flagged result is never handed on as internal/approved content
    let nonce: string | undefined;
    if (trust === 'untrusted') {
      nonce = this.nonce();
      items = neutralizeDeep(items, nonce);
    }
    const onScanError = (e: unknown) => this.observer.onWarning?.('guard ScanSecrets failed; local redaction used', { error: String(e) });
    const red = await redactDeep(items, this.scanner, onScanError);
    items = red.value;
    const budgeted = await applyResponseBudget(items, this.maxResponseBytes, this.outputStore, base.ctx.tenantId, base.invocationId);
    let env: GatewayEnvelope = {
      schemaVersion: 1, ok: true, capability: base.capability, toolId: base.toolId, backend: backendId, items: budgeted.items, trust,
      attempts: base.attempts, elapsedMs: base.elapsed(), invocationId: base.invocationId,
    };
    if (base.policyDecisionId) env.policyDecisionId = base.policyDecisionId;
    if (budgeted.overflow) env.overflow = budgeted.overflow;
    if (base.autoEnabled.length) env.autoEnabledToolsets = base.autoEnabled;
    if (flagged && screening) {
      // excerpts come from the raw result: redact them like the items before they leave the gateway
      const findings = (await redactDeep(screening.findings, this.scanner, onScanError)).value
        .map((f) => ({ ...f, excerpt: nonce ? neutralizeDeep(f.excerpt, nonce) : f.excerpt })) as NonNullable<GatewayEnvelope['injection']>['findings'];
      env.untrusted = true;
      env.injection = { score: screening.score, severity: screening.severity as 'low' | 'medium' | 'high', findings };
    }
    if (nonce) {
      env.nonce = nonce;
      const body = JSON.stringify(budgeted.items, null, 1) + (budgeted.overflow ? `\n${budgeted.overflow.summary}` : '');
      env.wrapped = wrapUntrusted(body, nonce, `${base.toolId}/${backendId}`, flagged && screening ? injectionWarning(screening) : undefined);
    }
    if (flagged && screening) env = await this.governFlaggedResult(base, tool, args, env, items, screening);
    // ---- ownership: record what this call created (branch, PR …)
    if (tool.ownership?.creates) {
      const c = tool.ownership.creates;
      const ref = c.ref(args, rawItems);
      if (ref && base.ctx.taskId) {
        try {
          await this.ownership.record({ tenantId: base.ctx.tenantId, kind: c.kind, externalRef: ref, ownerTaskId: base.ctx.taskId, createdByTool: tool.toolId, ttlMs: c.ttlMs });
        } catch (e) {
          this.observer.onWarning?.('ownership record failed', { ref, error: String(e) });
        }
      } else {
        this.observer.onWarning?.('created resource not recorded (missing ref or task id)', { toolId: tool.toolId });
      }
    }
    await this.audit(base, env, rawItems.length);
    this.observer.onEnvelope?.(env, tool);
    return env;
  }

  /**
   * A flagged result: ask the PDP (TOOL_RESULT; fail-open — the result stays marked untrusted), emit `tool.result_flagged`.
   * `ask` ⇒ withheld pending human review (APPROVAL_REQUIRED), `deny` ⇒ withheld (POLICY_DENY); the full output is kept
   * at an evidence ref either way. The backend call DID happen, so the idempotency claim is kept (no blind re-execution).
   */
  private async governFlaggedResult(base: CallBase, tool: ToolSpec, args: Record<string, unknown>, env: GatewayEnvelope, items: Record<string, unknown>[], s: InjectionScreening): Promise<GatewayEnvelope> {
    const summary = { score: s.score, severity: s.severity, findings: s.findings.map((f) => ({ kind: f.kind, severity: f.severity, path: f.path })) };
    let policy: NonNullable<GatewayEnvelope['injection']>['policy'];
    if (this.policy) {
      try {
        const r = await this.policy.evaluate({ phase: 'TOOL_RESULT', tool, args, ctx: base.ctx, screening: summary });
        policy = { verdict: r.verdict, reason: r.reason, ...(r.decisionId ? { decisionId: r.decisionId } : {}) };
      } catch (e) {
        policy = { verdict: 'error', reason: `TOOL_RESULT policy unavailable (fail-open, result stays untrusted): ${sanitizeMessage((e as Error).message ?? String(e))}` };
        this.observer.onWarning?.('TOOL_RESULT policy evaluation failed', { invocationId: base.invocationId, error: String(e) });
      }
    }
    let out: GatewayEnvelope = { ...env, injection: { ...env.injection!, ...(policy ? { policy } : {}) } };
    if (policy && (policy.verdict === 'ask' || policy.verdict === 'deny')) {
      const ref = env.overflow?.ref ?? await this.outputStore.put(base.ctx.tenantId, base.invocationId, items, byteLength(items));
      const code: ErrorCode = policy.verdict === 'ask' ? 'APPROVAL_REQUIRED' : 'POLICY_DENY';
      const message = policy.verdict === 'ask'
        ? `tool result withheld pending human review (possible prompt injection): ${policy.reason}${policy.decisionId ? ` (decision ${policy.decisionId})` : ''}; output kept at ${ref}`
        : `tool result withheld by policy (possible prompt injection): ${policy.reason}; output kept at ${ref}`;
      const { nonce: _n, wrapped: _w, overflow: _o, ...rest } = out;
      out = {
        ...rest, ok: false, items: [], withheld: { ref, verdict: policy.verdict, ...(policy.decisionId ? { decisionId: policy.decisionId } : {}) },
        error: { code, message: sanitizeMessage(message), hint: hintFor(code), retryable: false },
      };
      base.resultWithheld = true;
    }
    this.observer.onResultFlagged?.(out, tool);
    if (this.events) {
      const e = this.events.emit({
        eventType: 'tool.result_flagged', tenantId: base.ctx.tenantId, actor: 'svc:tool-gateway',
        ...(base.ctx.projectId ? { projectId: base.ctx.projectId } : {}), ...(base.ctx.taskId ? { taskId: base.ctx.taskId } : {}),
        idempotencyKey: `tool.result_flagged:${base.invocationId}`,
        payload: {
          invocationId: base.invocationId, toolId: tool.toolId, capability: tool.capability, backend: env.backend ?? '', sideEffectClass: tool.sideEffectClass,
          sessionId: base.ctx.sessionId ?? '', agentRunId: base.ctx.agentRunId ?? '', score: s.score, severity: s.severity,
          findings: (out.injection?.findings ?? []).map((f) => ({ kind: f.kind, severity: f.severity, path: f.path, excerpt: f.excerpt.slice(0, 160) })),
          verdict: policy?.verdict ?? 'none', policyReason: policy?.reason ?? '', policyDecisionId: policy?.decisionId ?? '', withheld: !!out.withheld, outputRef: out.withheld?.ref ?? '',
        },
      });
      await e.catch((err: unknown) => this.observer.onWarning?.('tool.result_flagged event append failed', { invocationId: base.invocationId, error: String(err) }));
    }
    return out;
  }

  private async fail(base: CallBase, code: ErrorCode, message: string, opts: { backend?: string; audit?: boolean } = {}): Promise<GatewayEnvelope> {
    const env: GatewayEnvelope = {
      schemaVersion: 1, ok: false, capability: base.capability, toolId: base.toolId, items: [], trust: 'system',
      attempts: base.attempts, elapsedMs: base.elapsed(), invocationId: base.invocationId,
      error: { code, message: sanitizeMessage(message), hint: hintFor(code), retryable: RETRYABLE_CODES.has(code) },
    };
    if (opts.backend) env.backend = opts.backend;
    if (base.policyDecisionId) env.policyDecisionId = base.policyDecisionId;
    if (base.autoEnabled.length) env.autoEnabledToolsets = base.autoEnabled;
    if (base.tool && opts.audit !== false) await this.audit(base, env, 0);
    this.observer.onEnvelope?.(env, base.tool);
    return env;
  }

  private recordOf(base: CallBase, tool: ToolSpec, o: { status: 'pending' | 'completed'; ok: boolean; trust: TrustLevel; itemCount: number; env?: GatewayEnvelope }): InvocationRecord {
    const { ctx } = base;
    const rec: InvocationRecord = {
      invocationId: base.invocationId, tenantId: ctx.tenantId, toolId: tool.toolId, capability: base.capability, sideEffectClass: tool.sideEffectClass,
      inputHash: base.inputHash ?? '', ok: o.ok, trust: o.trust, attempts: o.env?.attempts ?? [], elapsedMs: o.env?.elapsedMs ?? 0, itemCount: o.itemCount,
      fencingToken: ctx.fencingToken ?? 0, status: o.status, createdAt: this.clock.now().toISOString(),
    };
    if (ctx.projectId) rec.projectId = ctx.projectId;
    if (ctx.sessionId) rec.sessionId = ctx.sessionId;
    if (ctx.taskId) rec.taskId = ctx.taskId;
    if (ctx.agentRunId) rec.agentRunId = ctx.agentRunId;
    if (o.env?.backend) rec.backend = o.env.backend;
    if (o.env?.error) rec.errorCode = o.env.error.code;
    if (o.env?.overflow) rec.outputRef = o.env.overflow.ref;
    if (base.policyDecisionId) rec.policyDecisionId = base.policyDecisionId;
    if (o.env) rec.envelope = o.env;
    return rec;
  }

  private async audit(base: CallBase, env: GatewayEnvelope, itemCount: number): Promise<void> {
    const tool = base.tool!;
    const rec = this.recordOf(base, tool, { status: 'completed', ok: env.ok, trust: env.trust, itemCount, env });
    try {
      if (base.claimed && base.ctx.idempotencyKey) {
        // Keep the claim (replayable via Reconcile) when the call succeeded, or when a non-idempotent call reached a
        // backend and failed ambiguously (the write may have happened). Otherwise nothing happened: release the key so
        // the caller can retry with it, and audit the failure as a plain record.
        const reachedBackend = env.attempts.some((a) => !a.skipped);
        const ambiguous = !env.ok && !isIdempotent(tool) && reachedBackend && !!env.error && AMBIGUOUS_CODES.has(env.error.code);
        if (env.ok || ambiguous || base.resultWithheld) {
          rec.idempotencyKey = base.ctx.idempotencyKey;
          const done = await this.invocations.complete(rec);
          if (!done) this.observer.onWarning?.('idempotency claim lost before completion (fenced out by a newer token)', { key: base.ctx.idempotencyKey });
        } else {
          await this.invocations.releaseClaim(base.ctx.tenantId, base.ctx.idempotencyKey, base.ctx.fencingToken ?? 0);
          await this.invocations.record(rec);
        }
      } else {
        await this.invocations.record(rec); // pre-execution failures are audited without the key, so a retry is not replayed
      }
    } catch (e) {
      this.observer.onWarning?.('invocation audit failed', { invocationId: base.invocationId, error: String(e) });
    }
  }
}

/** Failure codes after which a non-idempotent write may still have taken effect. */
const AMBIGUOUS_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['TIMEOUT', 'UPSTREAM_TRANSIENT', 'UPSTREAM_BROKEN', 'INTERNAL']);
