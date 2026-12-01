/**
 * Harness operations BFF (console "Harness"): one implementation behind REST /v1/harness/* and tRPC `harness.*`.
 * Wraps the harness-runner's HarnessAdminService (sessions, loop timeline, checkpoints, resume requests, runner health)
 * and the control RPCs (Steer / Pause / Resume / Cancel), bridges StreamEvents for live updates, exposes budget control
 * and computed policy / approval-point views. The tenant ALWAYS comes from the authenticated caller.
 *
 * Operator actions (lead/admin, enforced by the transports): each one is recorded as an intervention through the
 * InterventionLogger (+ `intervention.recorded`) and as a `harness.operator_action` event BEFORE the harness is called;
 * the harness receives the actor as `user:<id>#<interventionId>` so it journals the same intervention instead of
 * recording it twice. A failed call is followed by a `harness.operator_action_failed` event.
 */
import type { AgentRole, InterventionReason, RiskTier } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import { systemClock, type Clock } from '../common/util.js';
import type { Caller } from '../api/facade.js';
import type { Db } from '../db/db.js';
import type { EventSink } from '../events/sink.js';
import { principalRef } from '../inbox/inbox.service.js';
import type { InterventionLogger } from '../inbox/interventions.js';
import type { PolicyService } from '../policy/policy.service.js';
import { PolicySettings } from '../policy/bundle.js';
import type { WorkflowService } from '../work/workflows.service.js';
import type { WorkItemService } from '../work/work-items.service.js';
import type { HarnessBudgetService, ScopeInfo, ScopeResolver } from './budgets.js';
import type { HarnessEventBridge } from './event-bridge.js';
import type { HarnessOpsClient, HarnessRef } from './harness.client.js';
import type { ListSessionsQuery, SessionDetail, SetBudgetInput } from './model.js';
import { approvalPoints, toolPolicyMatrix } from './policy-matrix.js';

export type OperatorAction = 'steer' | 'pause' | 'resume' | 'cancel' | 'resume_request';
const IV_TYPE: Record<OperatorAction, 'steering' | 'takeover' | 'cancel'> = { steer: 'steering', pause: 'takeover', resume: 'takeover', cancel: 'cancel', resume_request: 'takeover' };
const TERMINAL = new Set(['ready_for_verification', 'refused', 'failed', 'cancelled']);
const RESUMABLE = new Set(['paused', 'escalated']);

export interface HarnessOpsDeps {
  client: HarnessOpsClient; bridge: HarnessEventBridge; budgets: HarnessBudgetService; interventions: InterventionLogger; events: EventSink;
  policy: Pick<PolicyService, 'bundleView'>; workflows: Pick<WorkflowService, 'lease'>; clock?: Clock;
}

export interface LeaseView { holder: string; fencingToken: number; expiresAt: string; live: boolean }

export class HarnessOpsService {
  private readonly clock: Clock;
  /** (tenant, session) pairs recently verified against the harness (event polling stays cheap). */
  private readonly verified = new Map<string, number>();
  constructor(private readonly d: HarnessOpsDeps) { this.clock = d.clock ?? systemClock; }

  private ref(c: Caller, sessionId: string): HarnessRef { return { tenantId: c.tenantId, sessionId }; }

  // ------------------------------------------------------------------ reads
  listSessions(c: Caller, q: ListSessionsQuery) { return this.d.client.listSessions(c.tenantId, q); }

  private async leaseOf(c: Caller, taskId: string): Promise<LeaseView | null> {
    const l = await this.d.workflows.lease(c.tenantId, taskId).catch(() => null);
    if (!l) return null;
    return { holder: l.holder, fencingToken: l.fencingToken, expiresAt: l.expiresAt, live: new Date(l.expiresAt).getTime() > this.clock.now().getTime() };
  }

  /** What the operator can do right now (the UI hides what it cannot; the server re-checks every action). */
  operatorState(d: SessionDetail, lease: LeaseView | null) {
    const st = d.summary.state;
    const latest = d.checkpoints.find((x) => x.latest) ?? null;
    const resumeBlocked = !RESUMABLE.has(st) ? `session is ${st}`
      : !lease?.live ? 'the task has no live lease: request a resume from the checkpoint; the lease holder resumes it'
        : lease.fencingToken <= d.summary.fencingToken ? `the live lease token ${lease.fencingToken} is not newer than the session token ${d.summary.fencingToken}: request a resume instead`
          : null;
    return {
      terminal: TERMINAL.has(st), canSteer: !TERMINAL.has(st), canPause: !TERMINAL.has(st) && !RESUMABLE.has(st) && st !== 'pausing', canCancel: !TERMINAL.has(st),
      canResume: resumeBlocked === null, resumeBlockedReason: resumeBlocked, canRequestResume: !TERMINAL.has(st) && !!latest?.resumable, latestCheckpointId: latest?.checkpointId ?? null,
      pendingResumeRequest: d.resumeRequests.find((r) => r.status === 'pending') ?? null,
    };
  }

  async session(c: Caller, sessionId: string) {
    const d = await this.d.client.getSession(this.ref(c, sessionId));
    this.markVerified(c.tenantId, sessionId);
    const lease = await this.leaseOf(c, d.summary.taskId);
    return { ...d, lease, operator: this.operatorState(d, lease) };
  }

  async checkpoints(c: Caller, sessionId: string) {
    const items = await this.d.client.listCheckpoints(this.ref(c, sessionId));
    this.markVerified(c.tenantId, sessionId);
    return { items };
  }

  private markVerified(tenantId: string, sessionId: string) {
    this.verified.set(`${tenantId}\u0000${sessionId}`, this.clock.now().getTime());
    if (this.verified.size > 5000) for (const k of [...this.verified.keys()].slice(0, 1000)) this.verified.delete(k);
  }
  /** Tenant check before bridging: the harness answers NOT_FOUND for another tenant's session. */
  async assertSession(c: Caller, sessionId: string) {
    const k = `${c.tenantId}\u0000${sessionId}`;
    const at = this.verified.get(k);
    if (at !== undefined && this.clock.now().getTime() - at < 300_000) return;
    await this.d.client.listCheckpoints(this.ref(c, sessionId));
    this.markVerified(c.tenantId, sessionId);
  }

  /** Cursor-polled live events (same contract as tasks.events: `after` = last seen cursor). */
  async events(c: Caller, sessionId: string, after: number) {
    await this.assertSession(c, sessionId);
    return this.d.bridge.poll(c.tenantId, sessionId, after);
  }
  pollVerified(c: Caller, sessionId: string, after: number) { return this.d.bridge.poll(c.tenantId, sessionId, after); }
  subscribe(c: Caller, sessionId: string, fn: () => void) { return this.d.bridge.subscribe(c.tenantId, sessionId, fn); }

  runnerHealth(c: Caller) { return this.d.client.runnerHealth(c.tenantId); }

  private async settings(c: Caller) {
    const v = await this.d.policy.bundleView(c.tenantId, 'msn-default');
    return { settings: PolicySettings.parse(v.settings), version: v.settingsVersion };
  }
  async policyMatrix(c: Caller) { const s = await this.settings(c); return toolPolicyMatrix(s.settings, s.version); }
  async approvalPoints(c: Caller) { const s = await this.settings(c); return approvalPoints(await toolPolicyMatrix(s.settings, s.version)); }

  // ------------------------------------------------------------------ operator actions
  private async operate<T>(c: Caller, sessionId: string, action: OperatorAction, reasonCode: InterventionReason, detail: Record<string, unknown>,
    guard: (d: SessionDetail, lease: LeaseView | null) => void, call: (actor: string, d: SessionDetail, lease: LeaseView | null) => Promise<T>): Promise<{ result: T; interventionId: string }> {
    const d = await this.d.client.getSession(this.ref(c, sessionId)); // tenant check (NOT_FOUND across tenants) + task ids
    const lease = action === 'resume' ? await this.leaseOf(c, d.summary.taskId) : null;
    guard(d, lease);
    const who = principalRef(c.principal);
    const ids = { taskId: d.summary.taskId, ...(d.summary.workItemId ? { workItemId: d.summary.workItemId } : {}) };
    const iv = await this.d.interventions.record(c.tenantId, { type: IV_TYPE[action], reasonCode, actor: who, ...ids, payloadRef: `harness:${sessionId}:${action}` });
    await this.d.events.emit({ eventType: 'harness.operator_action', tenantId: c.tenantId, ...ids, actor: who, payload: { sessionId, action, interventionId: iv.interventionId, reasonCode, ...detail },
      idempotencyKey: `harness.operator_action:${iv.interventionId}` });
    try {
      return { result: await call(`${who}#${iv.interventionId}`, d, lease), interventionId: iv.interventionId };
    } catch (e) {
      const pe = e instanceof PlatformError ? e : new PlatformError('UPSTREAM_BROKEN', e instanceof Error ? e.message : String(e));
      await this.d.events.emit({ eventType: 'harness.operator_action_failed', tenantId: c.tenantId, ...ids, actor: who, payload: { sessionId, action, interventionId: iv.interventionId, code: pe.code, message: pe.message } }).catch(() => undefined);
      throw pe;
    }
  }

  private notTerminal(d: SessionDetail) { if (TERMINAL.has(d.summary.state)) throw new PlatformError('CONFLICT', `session ${d.summary.sessionId} is ${d.summary.state}`, 'SESSION_TERMINAL'); }

  async steer(c: Caller, sessionId: string, input: { message: string; reasonCode: InterventionReason }) {
    const r = await this.operate(c, sessionId, 'steer', input.reasonCode, { messageChars: input.message.length }, (d) => this.notTerminal(d),
      (actor) => this.d.client.steer(this.ref(c, sessionId), input.message, actor));
    return { ok: true as const, interventionId: r.interventionId };
  }

  async pause(c: Caller, sessionId: string, input: { reason: string; reasonCode: InterventionReason }) {
    const r = await this.operate(c, sessionId, 'pause', input.reasonCode, { reason: input.reason }, (d) => {
      this.notTerminal(d);
      if (RESUMABLE.has(d.summary.state)) throw new PlatformError('CONFLICT', `session is already ${d.summary.state}`, 'SESSION_PAUSED');
    }, () => this.d.client.pause(this.ref(c, sessionId)));
    return { ...r.result, interventionId: r.interventionId };
  }

  async cancel(c: Caller, sessionId: string, input: { reason: string; reasonCode: InterventionReason }) {
    const r = await this.operate(c, sessionId, 'cancel', input.reasonCode, { reason: input.reason }, (d) => this.notTerminal(d),
      (actor) => this.d.client.cancel(this.ref(c, sessionId), input.reason, actor));
    return { ok: true as const, interventionId: r.interventionId };
  }

  /**
   * Resume under the task's CURRENT live lease token (looked up here, never supplied by the operator). Without a newer
   * live lease the operator records a resume request instead (resumeFromCheckpoint).
   */
  async resume(c: Caller, sessionId: string, input: { reason: string; reasonCode: InterventionReason; checkpointId?: string }) {
    const r = await this.operate(c, sessionId, 'resume', input.reasonCode, { reason: input.reason, checkpointId: input.checkpointId ?? null }, (d, lease) => {
      const op = this.operatorState(d, lease);
      if (!op.canResume) throw new PlatformError('STALE_FENCING_TOKEN', `cannot resume now: ${op.resumeBlockedReason}`, 'NO_LIVE_LEASE', undefined, 'request a resume from the latest checkpoint');
    }, (_actor, d, lease) => this.d.client.resume(this.ref(c, sessionId), input.checkpointId ?? d.checkpoints.find((x) => x.latest)?.checkpointId ?? '', lease!.fencingToken));
    return { ...r.result, interventionId: r.interventionId };
  }

  async resumeFromCheckpoint(c: Caller, sessionId: string, input: { checkpointId: string; reason: string; reasonCode: InterventionReason }) {
    const r = await this.operate(c, sessionId, 'resume_request', input.reasonCode, { reason: input.reason, checkpointId: input.checkpointId }, (d) => {
      this.notTerminal(d);
      const cp = d.checkpoints.find((x) => x.checkpointId === input.checkpointId);
      if (!cp) throw new PlatformError('NOT_FOUND', `checkpoint ${input.checkpointId} not found for session ${sessionId}`);
      if (!cp.latest) throw new PlatformError('CONFLICT', cp.notResumableReason ?? 'not the latest checkpoint', 'CHECKPOINT_NOT_LATEST');
    }, (actor) => this.d.client.resumeFromCheckpoint(this.ref(c, sessionId), { checkpointId: input.checkpointId, actor, reason: input.reason }));
    return { ...r.result, interventionId: r.interventionId };
  }

  // ------------------------------------------------------------------ budgets
  budgets(c: Caller) { return this.d.budgets.list(c.tenantId); }
  budget(c: Caller, scope: { kind: 'task' | 'agent_run'; id: string }) { return this.d.budgets.view(c.tenantId, scope); }
  setBudget(c: Caller, input: SetBudgetInput) { return this.d.budgets.set({ tenantId: c.tenantId, ref: principalRef(c.principal) }, input); }
}

/** Resolves task context for a budget scope from the platform's own work model (RLS-scoped). */
export class WorkScopeResolver implements ScopeResolver {
  constructor(private readonly db: Db, private readonly workflows: Pick<WorkflowService, 'getTask'>, private readonly workItems: Pick<WorkItemService, 'get'>) {}
  async resolve(tenantId: string, scope: { kind: 'task' | 'agent_run'; id: string }): Promise<ScopeInfo> {
    let taskId = scope.id;
    if (scope.kind === 'agent_run') {
      const r = await this.db.withTenant(tenantId, (tx) => tx.query<{ task_id: string }>('SELECT task_id FROM exec.agent_runs WHERE agent_run_id = $1', [scope.id]));
      if (!r.rows[0]) throw new PlatformError('NOT_FOUND', `agent run ${scope.id} not found`);
      taskId = r.rows[0].task_id;
    }
    const t = await this.workflows.getTask(tenantId, taskId);
    const wi = await this.workItems.get(tenantId, t.workItemId);
    return { kind: scope.kind, id: scope.id, taskId, workItemId: t.workItemId, projectId: wi.projectId, riskTier: wi.riskTier as RiskTier, ...(t.role ? { role: t.role as AgentRole } : {}), planned: t.budget };
  }
}
