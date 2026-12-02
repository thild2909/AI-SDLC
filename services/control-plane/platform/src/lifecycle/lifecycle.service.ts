/**
 * Cross-module coordination of the delivery lifecycle (the glue between work, evidence, inbox, policy and the Go orchestrator):
 *  - intake → OrchestratorService.SubmitWorkItem (ref kept in work.orchestrations; retried by :start);
 *  - task transitions: `completed` / `needs_fix` carry a gate summary RECOMPUTED here from stored gate results; the
 *    orchestrator's gate_summary_hash must match it — callers can never assert gates passed;
 *  - work-item transitions: G1 / G6 / plan-approval / release-approval guards are derived from platform data;
 *  - human decisions (inbox, spec, plan) → signals to the orchestrator; policy ASK approvals resolve held state.
 */
import type { Db } from '../db/db.js';
import { type TaskStatus, type WorkItemKind, type WorkItemStatus, type AutonomyLevel, type RiskTier } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import type { ActorKind, Principal } from '../common/tx.js';
import { iso } from '../common/util.js';
import { AgentRole, SideEffectClass, type WorkflowDescriptor } from '../common/contracts.js';
import type { OrchestratorClient, SignalName, WorkflowRef } from '../clients/orchestrator.client.js';
import type { EventSink } from '../events/sink.js';
import { TargetKind } from '../evidence/core.js';
import type { EvidenceService } from '../evidence/evidence.service.js';
import { principalRef, type InboxService } from '../inbox/inbox.service.js';
import type { InterventionLogger } from '../inbox/interventions.js';
import type { ApprovalPackage, ApprovalRow, EscalationPayload, InboxItem } from '../inbox/types.js';
import type { PolicyService } from '../policy/policy.service.js';
import { evaluateGateSummary, gateSummaryHash } from '../work/gate-summary.js';
import type { ProjectService } from '../work/projects.service.js';
import type { SpecService } from '../work/specs.service.js';
import type { BacklogFields, WorkItemService } from '../work/work-items.service.js';
import type { WorkflowService } from '../work/workflows.service.js';
import type { TaskTransitionContext, WorkItemTransitionContext } from '../work/state-machines.js';
import { annotateActiveSpan, withSpan } from '../common/telemetry.js';

/** Approval actions the harness requests for its own session (re-evaluated through the PDP; no workflow waits on them). */
const HARNESS_SESSION_ACTIONS: ReadonlySet<string> = new Set(['budget.extend', 'agent.start']);
/** Signals an escalation's `diagnosis.signal` may name (the wait the orchestrator escalated after its approval timeout). */
const ESCALATION_SIGNALS = ['approval_decided', 'spec_approved', 'plan_approved'] as const;
const MAX_SIGNAL_ATTEMPTS = 30;
interface PendingSignal { tenantId: string; workItemId: string; name: SignalName; payload: Record<string, unknown>; actor: string; attempts: number }

export interface Orchestration { workItemId: string; workflowId?: string; runId?: string; status: 'submitted' | 'pending_submit' | 'held_dependencies'; lastError?: string; submittedAt?: string;
  /** Rework runs started for the work item (0 = only the first run). */
  reworkRound?: number }

export class OrchestrationStore {
  constructor(private readonly db: Db) {}
  async get(tenantId: string, workItemId: string): Promise<Orchestration | null> {
    const r = (await this.db.withTenant(tenantId, (tx) => tx.query<Record<string, unknown>>('SELECT * FROM work.orchestrations WHERE work_item_id = $1', [workItemId]))).rows[0];
    return r ? { workItemId, status: r.status as Orchestration['status'], ...(r.workflow_id ? { workflowId: String(r.workflow_id) } : {}), ...(r.run_id ? { runId: String(r.run_id) } : {}), ...(r.last_error ? { lastError: String(r.last_error) } : {}), ...(r.submitted_at ? { submittedAt: iso(r.submitted_at) } : {}), ...(Number(r.rework_round) > 0 ? { reworkRound: Number(r.rework_round) } : {}) } : null;
  }
  async put(tenantId: string, o: Orchestration): Promise<void> {
    await this.db.withTenant(tenantId, (tx) => tx.query(
      `INSERT INTO work.orchestrations (tenant_id, work_item_id, workflow_id, run_id, status, last_error, submitted_at, rework_round, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now())
       ON CONFLICT (work_item_id) DO UPDATE SET workflow_id = EXCLUDED.workflow_id, run_id = EXCLUDED.run_id, status = EXCLUDED.status, last_error = EXCLUDED.last_error, submitted_at = EXCLUDED.submitted_at, rework_round = EXCLUDED.rework_round, updated_at = now()`,
      [tenantId, o.workItemId, o.workflowId ?? null, o.runId ?? null, o.status, o.lastError ?? null, o.submittedAt ?? null, o.reworkRound ?? 0]));
  }
  /** Tenants with work items whose submit to the orchestrator failed (owner role: cross-tenant discovery only). */
  async pendingSubmitTenants(): Promise<string[]> {
    return this.db.system(async (tx) => (await tx.query<{ tenant_id: string }>(`SELECT DISTINCT tenant_id FROM work.orchestrations WHERE status = 'pending_submit'`)).rows.map((r) => r.tenant_id));
  }
  /** `pending_submit` stories of open work items, oldest first, not retried within `minAgeSec` (the failed submit bumps updated_at ⇒ natural backoff). */
  async listPendingSubmit(tenantId: string, minAgeSec: number, limit: number): Promise<string[]> {
    const r = await this.db.withTenant(tenantId, (tx) => tx.query<{ work_item_id: string }>(
      `SELECT o.work_item_id FROM work.orchestrations o JOIN work.work_items w ON w.work_item_id = o.work_item_id AND w.tenant_id = o.tenant_id
        WHERE o.status = 'pending_submit' AND o.updated_at <= now() - make_interval(secs => $1)
          AND w.status NOT IN ('done', 'rolled_back', 'rejected', 'cancelled')
        ORDER BY o.updated_at LIMIT $2`, [minAgeSec, limit]));
    return r.rows.map((x) => x.work_item_id);
  }
}

export interface IntakeInput { projectId: string; kind: WorkItemKind; title: string; description?: string; riskTier?: RiskTier; autonomy?: AutonomyLevel; touchedPaths?: string[]; repoRef?: string; baseCommit?: string;
  /** Pre-allocated id (idempotent create: the id claimed under the client's idempotency key). */
  workItemId?: string;
  /** Autopilot from intake (console Autonomous mode): Inbox items are decided by inbox/autopilot.ts on behalf of the creator. */
  autopilot?: boolean;
  /** Product backlog placement (0037). Epics / features are planning containers: never submitted to the orchestrator. */
  backlog?: BacklogFields;
  /** Create without submitting (the caller attaches requirement sources first, then calls submit). */
  deferSubmit?: boolean }

/** Actor of the automatic re-submit of a story whose earlier submit failed (orchestrator / Temporal unavailable). */
const RESUBMIT_PRINCIPAL: Principal = { id: 'orchestrator-resubmit', kind: 'service', roles: ['service'] };

/** Actor of the automatic start of a story whose dependencies are now done. */
const DEPENDENCY_PRINCIPAL: Principal = { id: 'backlog-dependencies', kind: 'service', roles: ['service'] };

export type ApprovalListener = (tenantId: string, approval: ApprovalRow, inboxItemId: string, actor: string, comment: string) => Promise<boolean>;

export class LifecycleService {
  private readonly approvalListeners: ApprovalListener[] = [];
  /** A module that owns an approval action routes final decisions itself (returns true when it handled the approval). */
  addApprovalListener(fn: ApprovalListener): void { this.approvalListeners.push(fn); }

  constructor(private readonly d: {
    workItems: WorkItemService; specs: SpecService; workflows: WorkflowService; projects: ProjectService; evidence: EvidenceService;
    inbox: InboxService; interventions: InterventionLogger; policy: PolicyService; orchestrator: OrchestratorClient; orchestrations: OrchestrationStore; events: EventSink;
    logger?: { warn(msg: string, data?: Record<string, unknown>): void };
    /** Delimited extracted text of the work item's requirement attachments, appended to the orchestrator description (backlog). */
    sourceDocuments?: (tenantId: string, workItemId: string) => Promise<string>;
    /** Requirement dependencies (backlog): a story waits for the stories it depends on to be done. */
    dependencies?: (tenantId: string, workItemId: string) => Promise<{ dependsOn: string[]; dependents: string[] }>;
  }) {}

  /** Stories this one depends on that are not done yet (empty without the backlog module). */
  async openDependencies(tenantId: string, workItemId: string): Promise<string[]> {
    if (!this.d.dependencies) return [];
    const { dependsOn } = await this.d.dependencies(tenantId, workItemId);
    const open: string[] = [];
    for (const id of dependsOn) {
      const dep = await this.d.workItems.get(tenantId, id).catch(() => null);
      if (!dep || dep.status !== 'done') open.push(id);
    }
    return open;
  }

  /**
   * A story done ⇒ its dependents that were held only by open dependencies (never submitted) start now. Best effort:
   * a failure leaves the dependent held (`:start` submits it).
   */
  private async startUnblockedDependents(tenantId: string, workItemId: string): Promise<void> {
    if (!this.d.dependencies) return;
    try {
      const { dependents } = await this.d.dependencies(tenantId, workItemId);
      for (const id of dependents) {
        const wi = await this.d.workItems.get(tenantId, id).catch(() => null);
        if (!wi || (wi.level ?? 'story') !== 'story' || wi.status !== 'intake') continue;
        if ((await this.d.orchestrations.get(tenantId, id))?.status !== 'held_dependencies') continue; // only stories held by dependencies, never a deliberate hold
        if ((await this.openDependencies(tenantId, id)).length) continue;
        await this.submit(tenantId, id, DEPENDENCY_PRINCIPAL);
        await this.d.events.emit({ eventType: 'work_item.dependencies_satisfied', tenantId, projectId: wi.projectId, workItemId: id, actor: principalRef(DEPENDENCY_PRINCIPAL), payload: { unblockedBy: workItemId } }).catch(() => undefined);
      }
    } catch (e) {
      this.d.logger?.warn('starting unblocked dependents failed', { tenantId, workItemId, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /**
   * Work item description + its requirement source documents + the goal / PRD of its parent feature / epic (all
   * bounded, delimited as untrusted; BacklogService.sourceDocuments) for the orchestrator.
   */
  private async orchestratorDescription(tenantId: string, workItemId: string, description: string): Promise<string> {
    if (!this.d.sourceDocuments) return description;
    try { return description + (await this.d.sourceDocuments(tenantId, workItemId)); } catch (e) {
      this.d.logger?.warn('requirement source documents unavailable (description sent without them)', { tenantId, workItemId, error: e instanceof Error ? e.message : String(e) });
      return description;
    }
  }

  // ------------------------------------------------------------------ intake & orchestration
  async intake(tenantId: string, by: Principal, input: IntakeInput) {
    const project = await this.d.projects.require(tenantId, input.projectId);
    const lead = by.roles.some((r) => ['lead', 'admin', 'platform-admin'].includes(r));
    const wi = await this.d.workItems.create(tenantId, {
      projectId: project.projectId, kind: input.kind, title: input.title, riskFloor: project.defaultRiskFloor, createdBy: principalRef(by), ...(input.workItemId ? { workItemId: input.workItemId } : {}),
      ...(input.description ? { description: input.description } : {}), ...(input.touchedPaths ? { touchedPaths: input.touchedPaths } : {}),
      ...(input.autonomy ? { requestedAutonomy: input.autonomy } : {}), ...(input.autopilot ? { autopilot: true } : {}), ...(input.riskTier && lead ? { riskTier: input.riskTier, riskOverrideBy: principalRef(by) } : {}),
      ...(input.backlog ? { backlog: input.backlog } : {}),
    }, { kind: by.kind === 'human' ? 'human' : 'system', id: by.id });
    // only stories run the delivery lifecycle: epics / features are planning containers (never submitted)
    if ((wi.level ?? 'story') !== 'story' || input.deferSubmit) return { workItem: wi, orchestration: null };
    return { workItem: wi, orchestration: await this.submitOrHold(tenantId, wi.workItemId, by, input) };
  }

  /** Intake submission: a story waits for the stories it depends on (held, started when the last one is done). */
  async submitOrHold(tenantId: string, workItemId: string, by: Principal, extra: { repoRef?: string; baseCommit?: string; touchedPaths?: string[] } = {}): Promise<Orchestration> {
    const open = await this.openDependencies(tenantId, workItemId).catch(() => [] as string[]);
    if (!open.length) return this.submit(tenantId, workItemId, by, extra);
    const held: Orchestration = { workItemId, status: 'held_dependencies', lastError: `waiting for: ${open.join(', ')}` };
    await this.d.orchestrations.put(tenantId, held);
    return held;
  }

  /** Submits (or re-submits) a work item to the Go orchestrator. Failure is recorded, never fatal for intake. */
  async submit(tenantId: string, workItemId: string, by: Principal, extra: { repoRef?: string; baseCommit?: string; touchedPaths?: string[] } = {}): Promise<Orchestration> {
    const existing = await this.d.orchestrations.get(tenantId, workItemId);
    if (existing?.status === 'submitted') return existing;
    const wi = await this.d.workItems.get(tenantId, workItemId);
    if ((wi.level ?? 'story') !== 'story') throw new PlatformError('BAD_INPUT', `work item ${workItemId} is a ${wi.level}: only stories run the delivery lifecycle`, 'PLANNING_CONTAINER');
    const open = await this.openDependencies(tenantId, workItemId);
    if (open.length) {
      await this.d.orchestrations.put(tenantId, { workItemId, status: 'held_dependencies', lastError: `waiting for: ${open.join(', ')}` });
      throw new PlatformError('BAD_INPUT', `work item ${workItemId} depends on work items that are not done: ${open.join(', ')}`, 'DEPENDENCIES_OPEN');
    }
    const description = await this.orchestratorDescription(tenantId, workItemId, wi.description);
    try {
      const ref = await this.d.orchestrator.submitWorkItem({
        scope: { tenantId, projectId: wi.projectId, principal: principalRef(by) }, workItemId, title: wi.title, description,
        ...(extra.repoRef ? { repoRef: extra.repoRef } : {}), ...(extra.baseCommit ? { baseCommit: extra.baseCommit } : {}), ...(extra.touchedPaths ? { touchedPaths: extra.touchedPaths } : {}),
      });
      const o: Orchestration = { workItemId, workflowId: ref.workflowId, runId: ref.runId, status: 'submitted', submittedAt: new Date().toISOString() };
      await this.d.orchestrations.put(tenantId, o);
      return o;
    } catch (e) {
      const o: Orchestration = { workItemId, status: 'pending_submit', lastError: e instanceof Error ? e.message : String(e) };
      await this.d.orchestrations.put(tenantId, o);
      this.d.logger?.warn('orchestrator submit failed (kept pending_submit)', { tenantId, workItemId, error: o.lastError });
      return o;
    }
  }

  /**
   * Rework (SDLC loop: feedback → planning → development): a work item whose lifecycle run ended with the item
   * `in_progress` (release changes requested) or `rolled_back` (a deployment containing it was rolled back) gets a new
   * run under the same workflow id. The run re-specifies with the feedback, re-plans (new plan round superseding the
   * started plan) and executes again. The orchestrator refuses while the previous run is still running (BUSY).
   */
  async rework(tenantId: string, workItemId: string, by: Principal, feedback: string): Promise<Orchestration> {
    const text = feedback.trim();
    if (!text) throw new PlatformError('BAD_INPUT', 'rework needs feedback (what must change)', 'FEEDBACK_REQUIRED');
    const wi = await this.d.workItems.get(tenantId, workItemId);
    if (wi.status !== 'in_progress' && wi.status !== 'rolled_back') throw new PlatformError('BAD_INPUT', `work item is ${wi.status}: rework applies to in_progress (changes requested) or rolled_back work items`, 'INVALID_STATE');
    const existing = await this.d.orchestrations.get(tenantId, workItemId);
    if (!existing?.workflowId) throw new PlatformError('BAD_INPUT', 'work item was never submitted to the orchestrator: use start', 'NOT_SUBMITTED');
    const round = (existing.reworkRound ?? 0) + 1;
    const ref = await this.d.orchestrator.submitWorkItem({
      scope: { tenantId, projectId: wi.projectId, principal: principalRef(by) }, workItemId, title: wi.title, description: await this.orchestratorDescription(tenantId, workItemId, wi.description ?? ''),
      rework: { round, fromStatus: wi.status, feedback: text, requestedBy: principalRef(by) },
    });
    const o: Orchestration = { workItemId, workflowId: ref.workflowId, runId: ref.runId, status: 'submitted', submittedAt: new Date().toISOString(), reworkRound: round };
    await this.d.orchestrations.put(tenantId, o);
    await this.d.events.emit({ eventType: 'work_item.rework_requested', tenantId, projectId: wi.projectId, workItemId, actor: principalRef(by),
      payload: { round, fromStatus: wi.status, feedback: text, runId: ref.runId }, idempotencyKey: `work_item.rework_requested:${workItemId}:${round}` });
    return o;
  }

  /**
   * Best-effort signal; returns whether it was delivered. The orchestrator consumes no NATS events for decisions, so a
   * failed delivery is queued (in memory) and re-sent by retryFailedSignals (inbox sweep). Minimal recovery: a restart
   * loses the queue — the orchestrator's approval timeout then escalates, and autopilot / resignal re-delivers the
   * original decision (see resignal).
   */
  async signal(tenantId: string, workItemId: string | undefined, name: SignalName, payload: Record<string, unknown>, actor: string): Promise<boolean> {
    if (!workItemId) return false;
    const ok = await this.deliver(tenantId, workItemId, name, payload, actor);
    if (!ok) this.queueRetry({ tenantId, workItemId, name, payload, actor, attempts: 1 });
    return ok;
  }

  private async deliver(tenantId: string, workItemId: string, name: SignalName, payload: Record<string, unknown>, actor: string): Promise<boolean> {
    const o = await this.d.orchestrations.get(tenantId, workItemId).catch(() => null);
    if (!o?.workflowId) return false;
    const ref: WorkflowRef = { tenantId, workflowId: o.workflowId, runId: o.runId ?? '' };
    try { await this.d.orchestrator.signal(ref, name, payload, actor); return true; } catch (e) {
      this.d.logger?.warn('orchestrator signal failed', { tenantId, workItemId, name, error: e instanceof Error ? e.message : String(e) });
      return false;
    }
  }

  private readonly failedSignals: PendingSignal[] = [];
  private queueRetry(s: PendingSignal) {
    if (s.attempts > MAX_SIGNAL_ATTEMPTS) {
      this.d.logger?.warn('orchestrator signal dropped after retries', { tenantId: s.tenantId, workItemId: s.workItemId, name: s.name, inboxItemId: s.payload.inbox_item_id });
      return;
    }
    if (this.failedSignals.length >= 1000) this.failedSignals.shift();
    this.failedSignals.push(s);
  }
  /** Re-sends signals whose delivery failed (called from the inbox sweep). Returns how many were delivered now. */
  async retryFailedSignals(): Promise<number> {
    const batch = this.failedSignals.splice(0, this.failedSignals.length);
    let delivered = 0;
    for (const s of batch) {
      if (await this.deliver(s.tenantId, s.workItemId, s.name, s.payload, s.actor)) delivered++;
      else this.queueRetry({ ...s, attempts: s.attempts + 1 });
    }
    return delivered;
  }
  /**
   * Re-submits stories stuck in `pending_submit` (the orchestrator or Temporal was down when they were started). Without
   * this they stayed unsubmitted forever once the outage ended. Runs from the inbox sweep; per tenant and per item
   * failures are isolated, and an item is retried at most every `minAgeSec` seconds.
   */
  async resubmitPending(o: { minAgeSec?: number; perTenant?: number } = {}): Promise<{ submitted: number; failed: number }> {
    let submitted = 0; let failed = 0;
    for (const tenantId of await this.d.orchestrations.pendingSubmitTenants()) {
      let ids: string[];
      try { ids = await this.d.orchestrations.listPendingSubmit(tenantId, o.minAgeSec ?? 30, o.perTenant ?? 20); } catch (e) {
        this.d.logger?.warn('pending_submit listing failed', { tenantId, error: e instanceof Error ? e.message : String(e) });
        continue;
      }
      for (const workItemId of ids) {
        try {
          const r = await this.submit(tenantId, workItemId, RESUBMIT_PRINCIPAL);
          if (r.status === 'submitted') submitted++; else failed++;
        } catch (e) { // dependencies reopened / no longer a story: submit already recorded why
          failed++;
          this.d.logger?.warn('re-submit refused', { tenantId, workItemId, error: e instanceof Error ? e.message : String(e) });
        }
        if (failed && !submitted) break; // orchestrator still down: don't hammer it with the rest of this tenant's items
      }
    }
    return { submitted, failed };
  }

  /** Pending re-deliveries (diagnostics / tests). */
  get pendingSignalCount() { return this.failedSignals.length; }

  /**
   * Re-sends the orchestrator signal of an already decided / answered Inbox item (a lost delivery). Idempotent on the
   * orchestrator side: signals are keyed by inbox_item_id and consumed once. Returns whether it was delivered.
   */
  async resignal(tenantId: string, itemId: string, actor = 'system:lifecycle'): Promise<boolean> {
    const item = await this.d.inbox.getItem(tenantId, itemId);
    if (item.status === 'open' || item.status === 'expired' || item.status === 'cancelled' || !item.response) return false;
    if (item.kind === 'approval') {
      const a = item.approvalId ? await this.d.inbox.getApproval(tenantId, item.approvalId) : null;
      if (!a?.decision || (a.decision !== 'approved' && a.decision !== 'rejected')) return false;
      const out = this.approvalSignal(item, a, item.response.text ?? '');
      if (!out) return false;
      return this.deliver(tenantId, a.workItemId ?? item.workItemId ?? (await this.workItemOfTask(tenantId, a.taskId)) ?? '', out.name, out.payload, item.response.by || actor);
    }
    const out = this.answerSignal(item, { ...(item.response.optionId ? { optionId: item.response.optionId } : {}), ...(item.response.text ? { answer: item.response.text } : {}) });
    if (!out) return false;
    return this.deliver(tenantId, item.workItemId ?? (await this.workItemOfTask(tenantId, item.taskId)) ?? '', out.name, out.payload, item.response.by || actor);
  }

  /**
   * The orchestrator waits on `spec_approved` (spec:), `plan_approved` (plan:) or `approval_decided` (release / other
   * orchestrator approvals). Approvals the HARNESS requested for one tool call / budget extension / agent start are
   * re-evaluated by the harness itself (PolicyService __msn_approval): no workflow waits on them, so no signal
   * (they only piled up unconsumed in the workflow's signal buffer and history).
   */
  private approvalSignal(item: InboxItem, a: ApprovalRow, comment: string): { name: SignalName; payload: Record<string, unknown> } | undefined {
    const details = ((a.package as ApprovalPackage).details ?? {}) as Record<string, unknown>;
    if (details.call_id !== undefined || details.native === true || HARNESS_SESSION_ACTIONS.has(a.action)) return undefined;
    const name: SignalName = a.action.startsWith('spec:') ? 'spec_approved' : a.action.startsWith('plan:') ? 'plan_approved' : 'approval_decided';
    return { name, payload: {
      inbox_item_id: item.itemId, approved: a.decision === 'approved', decision: a.decision, comment,
      approvalId: a.approvalId, action: a.action, packageHash: a.packageHash, recordHash: a.recordHash ?? null, taskId: a.taskId ?? null,
    } };
  }

  /**
   * Questions resume with `answer`; escalations with `approval_decided` — or with the signal the escalated wait is
   * blocked on (`diagnosis.signal` of the orchestrator's approval-timeout escalation: spec_approved / plan_approved),
   * else the decision never matched that wait. Harness escalations (origin `harness`) are signalled too: the
   * orchestrator waits on the harness's own Inbox item (`approval_decided` keyed by inbox_item_id, wil-graph-inbox-items)
   * instead of asking a second question — suppressing this signal deadlocked every escalated task.
   */
  private answerSignal(item: InboxItem, body: { optionId?: string; answer?: string; rationale?: string }): { name: SignalName; payload: Record<string, unknown> } | undefined {
    const esc = item.kind === 'escalation';
    const p = esc ? (item.payload as EscalationPayload) : undefined;
    const waited = String(p?.diagnosis?.signal ?? '');
    const name: SignalName = !esc ? 'answer' : (ESCALATION_SIGNALS as readonly string[]).includes(waited) ? (waited as SignalName) : 'approval_decided';
    const decision = body.optionId ?? body.answer ?? 'retry';
    return { name, payload: {
      inbox_item_id: item.itemId, answer: body.answer ?? body.optionId ?? '', itemId: item.itemId, kind: item.kind, optionId: body.optionId ?? null, text: body.answer ?? null, taskId: item.taskId ?? null,
      ...(esc ? { decision, comment: body.rationale ?? body.answer ?? '', ...(p?.diagnosis?.inbox_item_id ? { escalated_inbox_item_id: String(p.diagnosis.inbox_item_id) } : {}) } : {}),
    } };
  }

  // ------------------------------------------------------------------ task transitions (WorkService.TransitionTask)
  /**
   * INVARIANT: `completed` only for actor=orchestrator AND only when the gate summary recomputed from stored gate
   * results passes AND its hash equals the hash the orchestrator presents (bound to what it saw from EvaluateGates).
   */
  async transitionTask(tenantId: string, taskId: string, to: TaskStatus, input: { actorKind: ActorKind; actorId?: string; reason?: string; note?: string; fencingToken?: number; gateSummaryHash?: string; humanDecisionRef?: string; errorCode?: string; completionGuardPassed?: boolean; depsCompleted?: boolean }) {
    const actor = { kind: input.actorKind, id: input.actorId ?? input.actorKind };
    const tctx: TaskTransitionContext = { actor, ...(input.reason ? { reason: input.reason } : {}), ...(input.note ? { note: input.note } : {}), ...(input.fencingToken ? { fencingToken: input.fencingToken } : {}),
      ...(input.humanDecisionRef ? { humanDecisionRef: input.humanDecisionRef } : {}), ...(input.errorCode ? { errorCode: input.errorCode } : {}),
      ...(input.completionGuardPassed !== undefined ? { completionGuardPassed: input.completionGuardPassed } : {}), ...(input.depsCompleted !== undefined ? { depsCompleted: input.depsCompleted } : {}) };
    if (to === 'completed' || to === 'needs_fix') {
      if (to === 'completed' && actor.kind !== 'orchestrator') throw new PlatformError('PERMISSION_DENIED', `only the orchestrator may complete a task (actor ${actor.kind})`, 'ACTOR_NOT_ALLOWED');
      const { summary, hash } = await this.d.evidence.taskGateSummary(tenantId, taskId);
      if (to === 'completed') {
        if (!input.gateSummaryHash) throw new PlatformError('BAD_INPUT', 'completion requires gate_summary_hash from EvaluateGates', 'GATE_SUMMARY_REQUIRED');
        if (input.gateSummaryHash !== hash) throw new PlatformError('BUSY', 'gate summary changed since evaluation (hash mismatch: re-run EvaluateGates)', 'GATE_SUMMARY_MISMATCH');
        const ev = evaluateGateSummary(summary);
        if (!ev.passed) throw new PlatformError('BAD_INPUT', `completion requires passing gates (missing: ${ev.missing.join(',') || '-'}; failing: ${ev.failing.join(',') || '-'})`, 'GUARD_FAILED');
      }
      tctx.gateSummary = summary;
      // the Go orchestrator learns "awaiting verification" from the agent graph; record the implied running → verifying step
      const cur = await this.d.workflows.getTask(tenantId, taskId);
      if (actor.kind === 'orchestrator' && ['leased', 'running', 'checkpointed'].includes(cur.status)) {
        if (cur.status === 'leased') await this.d.workflows.transitionTask(tenantId, taskId, 'running', { actor, reason: 'execution_started', ...(cur.fencingToken !== undefined ? { fencingToken: cur.fencingToken } : {}) });
        if (cur.status === 'checkpointed') await this.d.workflows.transitionTask(tenantId, taskId, 'running', { actor, reason: 'resumed' });
        await this.d.workflows.transitionTask(tenantId, taskId, 'verifying', { actor, reason: 'completion_claim_accepted', completionGuardPassed: true });
      }
      delete tctx.fencingToken; // verdict transitions are not execution-plane writes; the lease is released right after
    }
    return this.d.workflows.transitionTask(tenantId, taskId, to, tctx);
  }

  /**
   * Completion-guard signal derived from platform data: the harness records `harness_completion` evidence (bound to the
   * task, produced by system:harness) only after its completion guard, entropy audit and task gates passed. When the
   * task carries a contract hash, the evidence must be for that contract (not a stale earlier contract).
   */
  async harnessCompletionRecorded(tenantId: string, taskId: string): Promise<boolean> {
    const task = await this.d.workflows.getTask(tenantId, taskId);
    for (const b of await this.d.evidence.bindings(tenantId, { targetKind: TargetKind.TASK, targetId: taskId })) {
      const ev = await this.d.evidence.get(tenantId, b.evidenceId);
      if (!ev || ev.method !== 'harness_completion' || ev.result !== 'passed' || ev.producer.principal !== 'system:harness') continue;
      if (task.contractHash && (ev.params as Record<string, unknown>).contract_hash !== task.contractHash) continue;
      return true;
    }
    return false;
  }

  // ------------------------------------------------------------------ work-item transitions (WorkService.TransitionWorkItem)
  async transitionWorkItem(tenantId: string, workItemId: string, to: WorkItemStatus, input: { actorKind: ActorKind; actorId?: string; reason?: string; note?: string }) {
    const tctx: WorkItemTransitionContext = { actor: { kind: input.actorKind, id: input.actorId ?? input.actorKind }, ...(input.reason ? { reason: input.reason } : {}), ...(input.note ? { note: input.note } : {}) };
    if (to === 'specified' || to === 'done' || to === 'awaiting_approval' || (to === 'clarifying' && input.reason === 'g0_passed')) {
      const { summary, evidenceIds } = await this.d.evidence.workItemGateSummary(tenantId, workItemId);
      tctx.gateSummary = summary;
      if (to === 'done') tctx.evidenceIds = evidenceIds;
    }
    const wi = await this.d.workItems.get(tenantId, workItemId);
    const approvedAction = async (prefixes: string[]) => {
      for (const it of (await this.d.inbox.list(tenantId, { workItemId, kind: 'approval', status: 'decided' })).reverse()) {
        const a = it.approvalId ? await this.d.inbox.getApproval(tenantId, it.approvalId) : null;
        if (a?.decision === 'approved' && prefixes.some((x) => a.action.startsWith(x))) return a.approvalId;
      }
      return undefined;
    };
    if (to === 'planned') {
      const wf = await this.d.workflows.workflowOfWorkItem(tenantId, workItemId);
      let pa = wf ? await this.d.workflows.planApproval(tenantId, wf.workflowId) : null;
      if (wf && !pa) {
        // T2+: the human approval requested by the orchestrator (`plan:<wi>`); T0–T1: plans are auto-approved by rule
        const human = await approvedAction(['plan:', 'plan']);
        if (human || ['T0', 'T1'].includes(wi.riskTier)) {
          await this.d.workflows.approvePlan(tenantId, wf.workflowId, { kind: 'orchestrator', id: human ? `inbox:${human}` : 'rule:tier-auto-approve' });
          pa = await this.d.workflows.planApproval(tenantId, wf.workflowId);
        }
      }
      if (pa && wf && pa.profileHash === wf.profileHash) tctx.planApprovalId = pa.approvalId;
    }
    if (to === 'releasing') {
      const approved = await approvedAction(['release', 'deploy', 'merge']);
      if (approved) tctx.approvalId = approved;
      else if (input.actorKind === 'orchestrator' && !(await this.releaseNeedsHuman(tenantId, workItemId, wi.riskTier))) tctx.approvalId = 'rule:release-auto-approve';
    }
    const moved = await this.d.workItems.transition(tenantId, workItemId, to, tctx);
    if (to === 'done') await this.startUnblockedDependents(tenantId, workItemId);
    return moved;
  }

  /** Mirrors the orchestrator's domain.ReleaseNeedsHumanApproval: tier ≥ T2 or any task SE3/SE4. */
  private async releaseNeedsHuman(tenantId: string, workItemId: string, tier: RiskTier): Promise<boolean> {
    if (['T2', 'T3', 'T4'].includes(tier)) return true;
    const wf = await this.d.workflows.workflowOfWorkItem(tenantId, workItemId);
    const tasks = wf ? await this.d.workflows.listTasks(tenantId, wf.workflowId) : [];
    return tasks.some((t) => t.sideEffectClass === 'SE3' || t.sideEffectClass === 'SE4');
  }

  /**
   * WorkService.UpsertPlan from the Go orchestrator: its plan ({tasks:[{id, role, title, depends_on, side_effect_class, …}]})
   * becomes a sealed platform descriptor. The spec lives in the AI service, so the plan is accepted only after the
   * platform's own G1 for the work item passed. Returns {plan_id, task_ids: planned id → platform task id, profile_hash}.
   */
  async upsertOrchestratorPlan(tenantId: string, workItemId: string, raw: Record<string, unknown>, actorId: string) {
    const platformSpec = await this.d.specs.specOfWorkItem(tenantId, workItemId);
    const isNative = Array.isArray(raw.nodes);
    let descriptor: unknown = raw;
    let external = false;
    if (!isNative) {
      const tasks = Array.isArray(raw.tasks) ? (raw.tasks as Array<Record<string, unknown>>) : [];
      if (!tasks.length) throw new PlatformError('BAD_INPUT', 'plan has no tasks', 'INVALID_DESCRIPTOR');
      descriptor = orchestratorPlanToDescriptor(tenantId, workItemId, raw, tasks);
      external = !platformSpec;
    }
    if (external) {
      const { summary } = await this.d.evidence.workItemGateSummary(tenantId, workItemId);
      if (!evaluateGateSummary({ ...summary, requiredGates: ['G1'] }, ['G1']).passed) throw new PlatformError('BLOCKED_SPEC', 'plans require a passing work-item G1 (EvaluateGates[G1]) first', 'SPEC_NOT_APPROVED');
    }
    const temporalWorkflowId = typeof raw.temporal_workflow_id === 'string' ? raw.temporal_workflow_id : undefined;
    // plan_round > 0: a re-plan / rework round seals a new plan id that supersedes the started one
    const supersede = num(raw.plan_round) > 0;
    const r = await this.d.workflows.upsertPlan(tenantId, descriptor, { kind: 'orchestrator', id: actorId }, { ...(temporalWorkflowId ? { temporalWorkflowId } : {}), externalSpec: external, supersede });
    return { plan_id: r.workflow.workflowId, profile_hash: r.workflow.profileHash, changed: r.changed, status: r.workflow.status, task_ids: Object.fromEntries(r.tasks.map((t) => [t.nodeId, t.taskId])) };
  }

  async cancelWorkItem(tenantId: string, workItemId: string, by: Principal, reason: string) {
    const wi = await this.d.workItems.transition(tenantId, workItemId, 'cancelled', { actor: { kind: 'human', id: by.id }, reason: 'cancelled', note: reason });
    // nothing about a cancelled work item stays actionable: its open questions / approvals / escalations are cancelled too
    for (const item of await this.d.inbox.list(tenantId, { workItemId, status: 'open' })) {
      try { await this.d.inbox.cancel(tenantId, item.itemId, principalRef(by), `work item cancelled: ${reason}`); } catch (e) {
        this.d.logger?.warn('inbox item cancellation failed', { tenantId, workItemId, itemId: item.itemId, error: e instanceof Error ? e.message : String(e) });
      }
    }
    await this.signal(tenantId, workItemId, 'cancel', { reason }, principalRef(by));
    return wi;
  }

  // ------------------------------------------------------------------ human decisions
  async approveSpec(tenantId: string, specId: string, version: number, by: Principal) {
    const v = await this.d.specs.getVersion(tenantId, specId, version);
    if (v.status === 'draft') await this.d.specs.submitForReview(tenantId, specId, version, { kind: 'human', id: by.id });
    const approved = await this.d.specs.approve(tenantId, specId, version, { kind: 'human', id: by.id });
    const signalled = await this.signal(tenantId, approved.workItemId, 'spec_approved', { specId, version, contentHash: approved.contentHash }, principalRef(by));
    return { spec: approved, signalled };
  }

  async approvePlan(tenantId: string, planId: string, by: Principal, expectedProfileHash?: string) {
    const r = await this.d.workflows.approvePlan(tenantId, planId, { kind: 'human', id: by.id }, expectedProfileHash);
    const wf = await this.d.workflows.getWorkflow(tenantId, planId);
    const signalled = await this.signal(tenantId, wf?.workItemId, 'plan_approved', { planId, profileHash: r.profileHash, approvalId: r.approvalId }, principalRef(by));
    return { ...r, signalled };
  }

  /** POST /inbox/{id}:decide — approvals (approve|reject), questions (answer), escalations (resolve). */
  decide(tenantId: string, itemId: string, by: Principal, body: { decision: 'approve' | 'reject' | 'answer' | 'resolve'; optionId?: string; answer?: string; rationale?: string; reasonCode?: string; packageHash?: string }) {
    // span `platform.inbox.decide`: item id/kind, decision, resulting status — never the answer/rationale text
    return withSpan('platform.inbox.decide', { 'msn.tenant_id': tenantId, 'msn.inbox.item_id': itemId, 'msn.inbox.decision': body.decision }, async (span) => {
      const r = await this.decideUntraced(tenantId, itemId, by, body);
      span.setAttributes({ 'msn.inbox.status': r.status, 'msn.inbox.awaiting_second_approver': r.awaitingSecondApprover });
      return r;
    });
  }

  private async decideUntraced(tenantId: string, itemId: string, by: Principal, body: { decision: 'approve' | 'reject' | 'answer' | 'resolve'; optionId?: string; answer?: string; rationale?: string; reasonCode?: string; packageHash?: string }) {
    const item = await this.d.inbox.getItem(tenantId, itemId);
    annotateActiveSpan({ 'msn.inbox.kind': item.kind, 'msn.task_id': item.taskId, 'msn.work_item_id': item.workItemId });
    let awaitingSecondApprover = false;
    if (item.kind === 'approval') {
      if (body.decision !== 'approve' && body.decision !== 'reject') throw new PlatformError('BAD_INPUT', 'approvals are decided with approve|reject');
      const a = await this.d.inbox.getApproval(tenantId, item.approvalId!);
      if (!a) throw new PlatformError('NOT_FOUND', `approval ${item.approvalId} not found`);
      const r = await this.d.inbox.decideApproval(tenantId, a.approvalId, { approver: by, decision: body.decision === 'approve' ? 'approved' : 'rejected', rationale: body.rationale ?? '', packageHash: body.packageHash ?? a.packageHash });
      awaitingSecondApprover = !r.final;
      if (r.final) {
        const pkg = a.package as ApprovalPackage;
        if (pkg.policyDecisionId) await this.d.policy.resolveAsk(tenantId, pkg.policyDecisionId, r.approval.decision === 'approved', principalRef(by)).catch((e) => this.d.logger?.warn('resolveAsk failed', { error: String(e) }));
        // the Go workflow waits on `spec_approved` for `spec:` approvals, `plan_approved` for `plan:` approvals and
        // `approval_decided` for release approvals / escalations; `inbox_item_id` keys the signal to the pending item
        // modules owning an approval action (deployments: `deploy:`) route the decision to their own workflow
        let routed = false;
        for (const l of this.approvalListeners) if (await l(tenantId, r.approval, itemId, principalRef(by), body.rationale ?? '')) routed = true;
        const out = routed ? undefined : this.approvalSignal(item, { ...r.approval, ...(r.record ? { recordHash: r.record.recordHash } : {}) }, body.rationale ?? '');
        if (out) await this.signal(tenantId, a.workItemId ?? item.workItemId ?? (await this.workItemOfTask(tenantId, a.taskId)), out.name, out.payload, principalRef(by));
      }
    } else {
      await this.d.inbox.answerQuestion(tenantId, itemId, { by, ...(body.optionId ? { optionId: body.optionId } : {}), ...(body.answer ? { text: body.answer } : {}), ...(body.reasonCode ? { reasonCode: body.reasonCode } : {}) });
      const out = this.answerSignal(item, body);
      if (out) await this.signal(tenantId, item.workItemId ?? (await this.workItemOfTask(tenantId, item.taskId)), out.name, out.payload, principalRef(by));
    }
    const after = await this.d.inbox.getItem(tenantId, itemId);
    return { inboxItemId: itemId, status: after.status === 'open' ? ('open' as const) : after.status === 'expired' ? ('expired' as const) : ('decided' as const), awaitingSecondApprover };
  }

  /** Steering = a recorded intervention + `task.steer_requested` event (delivered to the harness over NATS). */
  async steer(tenantId: string, taskId: string, by: Principal, message: string, reasonCode = 'AGENT_WRONG_APPROACH') {
    const t = await this.d.workflows.getTask(tenantId, taskId);
    const iv = await this.d.interventions.record(tenantId, { type: 'steering', reasonCode, actor: principalRef(by), taskId, workItemId: t.workItemId, payloadRef: `steer:${taskId}` });
    await this.d.events.emit({ eventType: 'task.steer_requested', tenantId, taskId, workItemId: t.workItemId, actor: principalRef(by), payload: { message, interventionId: iv.interventionId } });
    return iv;
  }

  private async workItemOfTask(tenantId: string, taskId?: string) {
    if (!taskId) return undefined;
    return (await this.d.workflows.getTask(tenantId, taskId).catch(() => undefined))?.workItemId;
  }

  /** Recomputed hash helper used by tests / diagnostics. */
  async currentTaskSummaryHash(tenantId: string, taskId: string) { return (await this.d.evidence.taskGateSummary(tenantId, taskId)).hash; }
  static hashOf = gateSummaryHash;
}

const num = (v: unknown, d = 0) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d);
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Go orchestrator plan → sealed-descriptor input. Unknown roles map to `developer` (the original is kept in the title). */
export function orchestratorPlanToDescriptor(tenantId: string, workItemId: string, raw: Record<string, unknown>, tasks: Array<Record<string, unknown>>): WorkflowDescriptor {
  return {
    workflowId: num(raw.plan_round) > 0 ? `wf_${workItemId}_r${Math.trunc(num(raw.plan_round))}` : `wf_${workItemId}`, tenantId, workItemId, specId: String(raw.spec_id ?? `ext:${workItemId}`), specVersion: Math.max(1, Math.trunc(num(raw.spec_version, 1))),
    nodes: tasks.map((t) => {
      const roleRaw = String(t.role ?? '').toLowerCase();
      const role = AgentRole.safeParse(roleRaw).success ? (roleRaw as AgentRole) : 'developer';
      const se = SideEffectClass.safeParse(String(t.side_effect_class ?? '').toUpperCase()).success ? (String(t.side_effect_class).toUpperCase() as SideEffectClass) : 'SE2';
      const b = (t.budget ?? {}) as Record<string, unknown>;
      const title = String(t.title ?? t.id);
      return {
        id: String(t.id), kind: 'agent' as const, role, title: role === roleRaw ? title : `[${roleRaw || 'unknown'}] ${title}`, dependsOn: strs(t.depends_on), sideEffectClass: se,
        effectPolicy: se === 'SE0' ? { kind: 'side_effect_free' as const } : { kind: 'idempotent' as const, keyTemplate: `${String(t.id)}:{attempt}` },
        acceptanceRefs: strs(t.acceptance_refs), ownershipPaths: strs(t.ownership_paths), maxAttempts: Math.max(1, Math.trunc(num(b.repair_loops, 3))),
        budget: { tokens: Math.trunc(num(b.tokens)), usd: num(b.usd), wallClockSec: Math.trunc(num(b.wall_clock_sec)), toolCalls: Math.trunc(num(b.tool_calls)) },
        ...(typeof t.output_contract === 'string' && t.output_contract ? { outputContract: t.output_contract } : {}),
        ...(typeof t.description === 'string' && t.description.trim() ? { description: t.description.trim().slice(0, 4000) } : {}),
      };
    }),
    edges: [],
  };
}
