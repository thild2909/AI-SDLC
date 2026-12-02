/**
 * Plans (sealed workflow descriptors) and the task lifecycle — the ONLY writer of task state (docs/03 §5.1, §6.2).
 */
import { createHash } from 'node:crypto';
import type { Budget, SideEffectClass, TaskStatus, WorkflowDescriptor } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import { actorRef, type Actor, type TxContext } from '../common/tx.js';
import { newId, systemClock, type Clock } from '../common/util.js';
import { nullEventSink, type EventSink } from '../events/sink.js';
import { DescriptorValidationError, computeProfileHash, predecessors, sealDescriptor, validateDescriptor, type SealedDescriptor } from './descriptor.js';
import type { LeaseManager } from './lease.js';
import { computeFrontier, selectRunnable, type Frontier, type SchedTask, type Selection } from './scheduler.js';
import { RELEASES_LEASE, TASK_ACTIVE, TASK_TERMINAL, checkTaskTransition, taskTransitionEffects, type TaskTransitionContext } from './state-machines.js';
import type { Lease, TaskRecord, WorkStore, WorkflowRecord } from './types.js';

/** WorkService.AddDelegatedTask input (orchestrator wil-delegation). */
export interface DelegatedTaskInput {
  workItemId: string; parentTaskId: string; delegationId: string; idempotencyKey: string;
  role?: string; title?: string; ownershipPaths?: string[]; sideEffectClass?: SideEffectClass; depth?: number;
  budget?: Partial<Budget>; requestedBy?: string;
}
interface DelegationContract { delegation: { parentTaskId: string; delegationId: string; depth: number; idempotencyKey: string; requestedBy: string } }
const SE_RANK: Record<SideEffectClass, number> = { SE0: 0, SE1: 1, SE2: 2, SE3: 3, SE4: 4 };
/** Deterministic child task id: same (work item, idempotency key) ⇒ same task. */
export const delegatedTaskId = (workItemId: string, key: string) => `t_dlg_${createHash('sha256').update(`${workItemId}\n${key}`).digest('hex').slice(0, 24)}`;
/** The delegation link of a delegated task (undefined for planned tasks). */
export function delegationOf(t: Pick<TaskRecord, 'contract'>): DelegationContract['delegation'] | undefined {
  const c = t.contract as Partial<DelegationContract> | undefined;
  return c && typeof c === 'object' && c.delegation && typeof c.delegation.parentTaskId === 'string' ? c.delegation : undefined;
}
const isGlob = (s: string) => /[*?[]/.test(s);
const normPath = (s: string) => s.trim().replace(/\\/g, '/').replace(/^\.\//, '');
/** Ownership pattern `child` is contained in `parent` (mirrors the orchestrator's domain.PathWithin: literal, dir/** or glob match). */
export function pathWithin(child: string, parent: string): boolean {
  const c = normPath(child); let p = normPath(parent);
  if (p === '' || p === '**' || p === '**/*') return true;
  if (c === '') return false;
  if (c === p) return true;
  if (!isGlob(p)) { p = p.replace(/\/$/, ''); return c === p || c.startsWith(`${p}/`); }
  if (p.endsWith('/**') && !isGlob(p.slice(0, -3))) { const base = p.slice(0, -3); return c === base || c.startsWith(`${base}/`); }
  if (isGlob(c)) return false;
  const re = p.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '.*');
  return new RegExp(`^${re}$`).test(c);
}

export class WorkflowService {
  constructor(private readonly store: WorkStore, private readonly leases: LeaseManager, private readonly events: EventSink = nullEventSink, private readonly clock: Clock = systemClock) {}

  private seal(tenantId: string, descriptor: unknown, knownAc: string[] | undefined): SealedDescriptor {
    try {
      const sealed = sealDescriptor(descriptor, knownAc ? { knownAcceptanceIds: knownAc } : {});
      if (sealed.tenantId !== tenantId) throw new PlatformError('BAD_INPUT', 'descriptor tenantId does not match the caller tenant', 'INVALID_DESCRIPTOR');
      return sealed;
    } catch (e) {
      if (e instanceof DescriptorValidationError) throw new PlatformError('BAD_INPUT', e.message, e.errors.some((x) => x.code === 'SEAL_MISMATCH') ? 'SEAL_MISMATCH' : 'INVALID_DESCRIPTOR', e.errors);
      throw e;
    }
  }
  private preValidate(descriptor: unknown): WorkflowDescriptor {
    const v = validateDescriptor(descriptor);
    if (!v.ok || !v.descriptor) throw new PlatformError('BAD_INPUT', `invalid workflow descriptor: ${v.errors.map((e) => e.message).join('; ')}`, 'INVALID_DESCRIPTOR', v.errors);
    return v.descriptor;
  }
  private async approvedSpecAcIds(ctx: TxContext, d: { specId: string; specVersion: number; workItemId: string }): Promise<string[]> {
    const v = await this.store.getSpecVersion(ctx, d.specId, d.specVersion);
    if (!v) throw new PlatformError('NOT_FOUND', `spec ${d.specId}@${d.specVersion} not found`, 'NOT_FOUND');
    if (v.status !== 'approved') throw new PlatformError('BLOCKED_SPEC', `spec ${d.specId}@${d.specVersion} is ${v.status}; plans require an approved spec (G1)`, 'SPEC_NOT_APPROVED');
    if (v.workItemId !== d.workItemId) throw new PlatformError('BAD_INPUT', 'descriptor work item does not match the spec', 'INVALID_DESCRIPTOR');
    return v.body.acceptanceCriteria.map((a) => a.acId);
  }
  private materialize(tenantId: string, sealed: SealedDescriptor): TaskRecord[] {
    const now = this.clock.now().toISOString();
    const idOf = new Map(sealed.nodes.map((n) => [n.id, newId('t')]));
    const preds = predecessors(sealed);
    return sealed.nodes.map((n) => {
      const t: TaskRecord = {
        taskId: idOf.get(n.id)!, tenantId, workflowId: sealed.workflowId, workItemId: sealed.workItemId, nodeId: n.id, title: n.title,
        nodeKind: n.kind, sideEffectClass: n.sideEffectClass, effectPolicy: n.effectPolicy,
        status: 'pending', verificationStatus: 'unverified', attempt: 0, maxAttempts: n.maxAttempts,
        budget: n.budget, spent: {}, ownershipPaths: [...n.ownershipPaths], priority: 0, blocked: false,
        dependsOn: (preds.get(n.id) ?? []).map((p) => idOf.get(p)!), acceptanceRefs: [...n.acceptanceRefs], updatedAt: now,
      };
      if (n.role) t.role = n.role;
      if (n.outputContract) t.outputContract = n.outputContract;
      if (n.description) t.description = n.description;
      return t;
    });
  }

  /**
   * UpsertPlan: validates + seals against the approved spec and materialises tasks (`pending`). Re-submitting
   * identical content is a no-op; a changed plan is accepted only before the workflow started (new profileHash).
   */
  /**
   * `externalSpec`: the spec lives in the AI service (Go orchestrator flow) — the caller MUST have verified that the
   * work item's G1 gate passed on recorded spec evidence; AC refs are then not cross-checked against a platform spec.
   */
  /**
   * `supersede`: a re-plan / rework round (orchestrator `plan_round` > 0) seals a NEW plan id; the work item's previous
   * plan is superseded — cancelled when still sealed/running (its open tasks were already cancelled by the orchestrator),
   * kept as history when completed. A sealed plan is never rewritten after it started.
   */
  upsertPlan(tenantId: string, descriptor: unknown, actor: Actor, opts: { temporalWorkflowId?: string; externalSpec?: boolean; supersede?: boolean } = {}, outer?: TxContext): Promise<{ workflow: WorkflowRecord; tasks: TaskRecord[]; changed: boolean }> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const raw = this.preValidate(descriptor);
      const acIds = opts.externalSpec ? undefined : await this.approvedSpecAcIds(ctx, raw);
      const existing = await this.store.getWorkflow(ctx, raw.workflowId);
      if (!existing) {
        const sealed = this.seal(tenantId, descriptor, acIds);
        const other = await this.store.getWorkflowByWorkItem(ctx, sealed.workItemId);
        const now = this.clock.now().toISOString();
        if (other && other.status !== 'cancelled' && other.status !== 'failed') {
          if (!opts.supersede) throw new PlatformError('BUSY', `work item ${sealed.workItemId} already has plan ${other.workflowId}`, 'INVALID_STATE');
          if (other.status === 'sealed' || other.status === 'running') await this.store.updateWorkflowStatus(ctx, other.workflowId, other.status, 'cancelled', now);
          await this.events.emit({
            eventType: 'plan.superseded', tenantId, workItemId: sealed.workItemId, actor: actorRef(actor),
            payload: { workflowId: other.workflowId, supersededBy: sealed.workflowId, previousStatus: other.status }, idempotencyKey: `plan.superseded:${other.workflowId}:${sealed.workflowId}`,
          }, ctx);
        }
        const workflow: WorkflowRecord = {
          workflowId: sealed.workflowId, tenantId, workItemId: sealed.workItemId, specId: sealed.specId, specVersion: sealed.specVersion,
          descriptor: sealed as WorkflowDescriptor, profileHash: sealed.profileHash, temporalWorkflowId: opts.temporalWorkflowId ?? `msn-wf-${sealed.workflowId}`,
          status: 'sealed', createdAt: now, updatedAt: now,
        };
        await this.store.insertWorkflow(ctx, workflow);
        const tasks = this.materialize(tenantId, sealed);
        await this.store.insertTasks(ctx, tasks);
        await this.events.emit({
          eventType: 'plan.sealed', tenantId, workItemId: sealed.workItemId, actor: actorRef(actor),
          payload: { workflowId: sealed.workflowId, profileHash: sealed.profileHash, specId: sealed.specId, specVersion: sealed.specVersion, nodes: sealed.nodes.length },
          idempotencyKey: `plan.sealed:${sealed.workflowId}:${sealed.profileHash}`,
        }, ctx);
        return { workflow, tasks, changed: true };
      }
      const tasks = await this.store.listTasks(ctx, existing.workflowId);
      const sealed = this.seal(tenantId, { ...raw, profileHash: undefined }, acIds);
      if (sealed.profileHash === existing.profileHash) return { workflow: existing, tasks, changed: false };
      const started = existing.status !== 'sealed' || tasks.some((t) => t.status !== 'pending' && t.status !== 'ready');
      if (started) throw new PlatformError('BAD_INPUT', `workflow ${existing.workflowId} already started; sealed plan ${existing.profileHash} is immutable`, 'WORKFLOW_STARTED');
      if (await this.store.getPlanApproval(ctx, existing.workflowId)) throw new PlatformError('BAD_INPUT', `plan ${existing.workflowId} was approved; it can no longer change`, 'WORKFLOW_STARTED');
      const now = this.clock.now().toISOString();
      if (!(await this.store.replaceWorkflowDescriptor(ctx, existing.workflowId, existing.profileHash, sealed as WorkflowDescriptor, sealed.profileHash, now))) throw new PlatformError('BUSY', `workflow ${existing.workflowId} changed concurrently`, 'CONCURRENT_MODIFICATION');
      await this.store.deleteTasksOfWorkflow(ctx, existing.workflowId);
      const fresh = this.materialize(tenantId, sealed);
      await this.store.insertTasks(ctx, fresh);
      await this.events.emit({
        eventType: 'plan.sealed', tenantId, workItemId: sealed.workItemId, actor: actorRef(actor),
        payload: { workflowId: existing.workflowId, profileHash: sealed.profileHash, previousProfileHash: existing.profileHash, specId: sealed.specId, specVersion: sealed.specVersion, nodes: sealed.nodes.length },
        idempotencyKey: `plan.sealed:${existing.workflowId}:${sealed.profileHash}`,
      }, ctx);
      return { workflow: { ...existing, descriptor: sealed as WorkflowDescriptor, profileHash: sealed.profileHash, updatedAt: now }, tasks: fresh, changed: true };
    }, outer);
  }

  /** Human plan approval; binds to the exact profileHash it was shown. */
  approvePlan(tenantId: string, workflowId: string, approver: Actor, expectedProfileHash?: string, outer?: TxContext) {
    return this.store.runInTx(tenantId, async (ctx) => {
      if (approver.kind !== 'human' && approver.kind !== 'orchestrator') throw new PlatformError('PERMISSION_DENIED', 'plans are approved by humans', 'ACTOR_NOT_ALLOWED');
      const wf = await this.store.getWorkflow(ctx, workflowId);
      if (!wf) throw new PlatformError('NOT_FOUND', `plan ${workflowId} not found`, 'NOT_FOUND');
      if (expectedProfileHash && expectedProfileHash !== wf.profileHash) throw new PlatformError('BUSY', `plan changed: profileHash is ${wf.profileHash}`, 'SEAL_MISMATCH');
      if (computeProfileHash(wf.descriptor) !== wf.profileHash) throw new PlatformError('INTERNAL', `plan ${workflowId} seal is broken (stored descriptor edited out of band)`, 'SEAL_MISMATCH');
      const existing = await this.store.getPlanApproval(ctx, workflowId);
      if (existing) return { ...existing, workflowId, alreadyApproved: true };
      const rec = { approvalId: newId('pa'), workflowId, profileHash: wf.profileHash, approvedBy: actorRef(approver), approvedAt: this.clock.now().toISOString() };
      await this.store.recordPlanApproval(ctx, rec);
      await this.events.emit({ eventType: 'plan.approved', tenantId, workItemId: wf.workItemId, actor: rec.approvedBy, payload: { workflowId, profileHash: wf.profileHash, approvalId: rec.approvalId }, idempotencyKey: `plan.approved:${workflowId}` }, ctx);
      return { ...rec, alreadyApproved: false };
    }, outer);
  }

  planApproval(tenantId: string, workflowId: string, outer?: TxContext) { return this.store.runInTx(tenantId, (ctx) => this.store.getPlanApproval(ctx, workflowId), outer); }
  getWorkflow(tenantId: string, workflowId: string) { return this.store.runInTx(tenantId, (ctx) => this.store.getWorkflow(ctx, workflowId)); }
  workflowOfWorkItem(tenantId: string, workItemId: string, outer?: TxContext) { return this.store.runInTx(tenantId, (ctx) => this.store.getWorkflowByWorkItem(ctx, workItemId), outer); }
  listTasks(tenantId: string, workflowId: string) { return this.store.runInTx(tenantId, (ctx) => this.store.listTasks(ctx, workflowId)); }
  async getTask(tenantId: string, taskId: string, outer?: TxContext): Promise<TaskRecord> {
    const t = await this.store.runInTx(tenantId, (ctx) => this.store.getTask(ctx, taskId), outer);
    if (!t) throw new PlatformError('NOT_FOUND', `task ${taskId} not found`, 'NOT_FOUND');
    return t;
  }
  validateFencing(tenantId: string, taskId: string, token: number) { return this.leases.validateFencing(tenantId, taskId, token); }
  lease(tenantId: string, taskId: string) { return this.store.runInTx(tenantId, (ctx) => this.store.getLease(ctx, taskId)); }

  /**
   * The single entry point for task state changes: §6.2 table (actor kinds, reasons, guards — incl. "completed only
   * by the orchestrator with a passing gate summary"), fencing validation for execution-plane writes, CAS + event in one tx.
   */
  transitionTask(tenantId: string, taskId: string, to: TaskStatus, tctx: TaskTransitionContext, outer?: TxContext): Promise<TaskRecord> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const task = await this.store.getTask(ctx, taskId);
      if (!task) throw new PlatformError('NOT_FOUND', `task ${taskId} not found`, 'NOT_FOUND');
      const chk = checkTaskTransition(task, to, tctx);
      if (!chk.ok) throw new PlatformError(chk.error === 'ACTOR_NOT_ALLOWED' ? 'PERMISSION_DENIED' : 'BAD_INPUT', chk.message, chk.error, { from: task.status, to });
      const issuesToken = to === 'leased';
      if (tctx.actor.kind === 'harness' && (tctx.fencingToken === undefined || tctx.fencingToken <= 0)) throw new PlatformError('STALE_FENCING_TOKEN', 'harness transitions must carry a fencing token', 'STALE_FENCING_TOKEN');
      if (!issuesToken && tctx.fencingToken !== undefined && tctx.fencingToken > 0 && TASK_ACTIVE.has(task.status)) {
        // leaving execution with the lease's own (possibly expired) token is allowed: recovery after an outage must work
        await this.leases.validateFencing(tenantId, taskId, tctx.fencingToken, ctx, { allowExpired: (to === 'recovering' || to === 'cancelled') && tctx.actor.kind !== 'harness' });
      }
      const patch = taskTransitionEffects(task, to, tctx);
      const at = this.clock.now().toISOString();
      const updated = await this.store.updateTask(ctx, taskId, task.status, patch, at);
      if (!updated) throw new PlatformError('BUSY', `task ${taskId} changed concurrently`, 'CONCURRENT_MODIFICATION');
      // leaving execution releases the lease: a stale holder's later writes then fail fencing validation
      if (RELEASES_LEASE.has(to)) { const l = await this.store.getLease(ctx, taskId); if (l) await this.store.deleteLease(ctx, taskId, l.fencingToken); }
      await this.events.emit({
        eventType: 'task.state_changed', tenantId, workItemId: task.workItemId, taskId, actor: actorRef(tctx.actor),
        payload: {
          from: task.status, to, reason: chk.reason, note: tctx.note ?? null, fencingToken: updated.fencingToken ?? null, attempt: updated.attempt,
          ...(to === 'completed' || to === 'needs_fix' ? { gateSummary: tctx.gateSummary } : {}), ...(tctx.errorCode ? { errorCode: tctx.errorCode } : {}),
          ...(tctx.humanDecisionRef ? { humanDecisionRef: tctx.humanDecisionRef } : {}),
        },
        idempotencyKey: `task.state_changed:${taskId}:${task.status}->${to}:${task.updatedAt}:${task.attempt}:${task.fencingToken ?? 0}`,
      }, ctx);
      await this.afterTaskChange(ctx, updated, task.status);
      return updated;
    }, outer);
  }

  private async afterTaskChange(ctx: TxContext, t: TaskRecord, from: TaskStatus) {
    const now = this.clock.now().toISOString();
    if (t.status === 'leased' && from === 'ready') await this.store.updateWorkflowStatus(ctx, t.workflowId, 'sealed', 'running', now);
    if (TASK_TERMINAL.has(t.status)) {
      const all = await this.store.listTasks(ctx, t.workflowId);
      if (all.every((x) => TASK_TERMINAL.has(x.status))) {
        const to = all.some((x) => x.status === 'failed') ? 'failed' : all.every((x) => x.status === 'cancelled') ? 'cancelled' : 'completed';
        if (await this.store.updateWorkflowStatus(ctx, t.workflowId, 'running', to, now)) {
          await this.events.emit({ eventType: 'workflow.finished', tenantId: t.tenantId, workItemId: t.workItemId, actor: 'system:workflow-service', payload: { workflowId: t.workflowId, status: to } }, ctx);
        }
      }
    }
  }

  /** Promotes satisfied `pending` tasks to `ready` and selects runnable ones (priority, ownership conflicts, capacity). */
  refreshFrontier(tenantId: string, workflowId: string, opts: { capacity?: number; evaluateCondition?: (c: string) => boolean | undefined } = {}, outer?: TxContext): Promise<{ promoted: TaskRecord[]; frontier: Frontier; selection: Selection }> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const wf = await this.store.getWorkflow(ctx, workflowId);
      if (!wf) throw new PlatformError('NOT_FOUND', `workflow ${workflowId} not found`, 'NOT_FOUND');
      const tasks = await this.store.listTasks(ctx, workflowId);
      const preds = predecessors(wf.descriptor);
      const sched = (t: TaskRecord): SchedTask => ({ taskId: t.taskId, nodeId: t.nodeId, status: t.status, dependsOn: preds.get(t.nodeId) ?? [], ownershipPaths: t.ownershipPaths, priority: t.priority, blocked: t.blocked, nodeKind: t.nodeKind, ...(t.outputContract ? { outputContract: t.outputContract } : {}) });
      const frontier = computeFrontier({ tasks: tasks.map(sched), edges: wf.descriptor.edges, ...(opts.evaluateCondition ? { evaluateCondition: (c: string) => opts.evaluateCondition!(c) } : {}) });
      const promoted: TaskRecord[] = [];
      for (const r of frontier.ready) if (r.status === 'pending') promoted.push(await this.transitionTask(tenantId, r.taskId, 'ready', { actor: { kind: 'system', id: 'scheduler' }, depsCompleted: true }, ctx));
      const ready = frontier.ready.map((r) => ({ ...r, status: 'ready' as TaskStatus }));
      const selection = selectRunnable(ready, tasks.filter((t) => TASK_ACTIVE.has(t.status)).map(sched), opts.capacity ?? Number.POSITIVE_INFINITY, frontier.order);
      return { promoted, frontier, selection };
    }, outer);
  }

  /** Claim = lease + fencing token + ready/recovering → leased, atomically (orchestrator-driven). */
  claimTask(tenantId: string, taskId: string, holder: string, ttlMs?: number, outer?: TxContext): Promise<{ task: TaskRecord; lease: Lease }> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const task = await this.store.getTask(ctx, taskId);
      if (!task) throw new PlatformError('NOT_FOUND', `task ${taskId} not found`, 'NOT_FOUND');
      if (task.status === 'pending') {
        // the orchestrator decides readiness (CanLease); the platform still verifies every predecessor completed
        const deps = await Promise.all(task.dependsOn.map((d) => this.store.getTask(ctx, d)));
        const open = deps.filter((d) => d?.status !== 'completed').map((d, i) => d?.taskId ?? task.dependsOn[i]);
        if (open.length) throw new PlatformError('BAD_INPUT', `task ${taskId} is pending; predecessors not completed: ${open.join(', ')}`, 'INVALID_TRANSITION');
        await this.transitionTask(tenantId, taskId, 'ready', { actor: { kind: 'system', id: 'scheduler' }, depsCompleted: true }, ctx);
        task.status = 'ready';
      }
      if (!['ready', 'recovering', 'leased', 'needs_fix'].includes(task.status)) throw new PlatformError('BAD_INPUT', `task ${taskId} is ${task.status}; only pending(deps done)/ready/recovering/needs_fix tasks can be claimed`, 'INVALID_TRANSITION');
      const grant = await this.leases.claim(tenantId, taskId, holder, ttlMs, ctx);
      if (grant.renewed) return { task, lease: grant.lease };
      if (task.status === 'leased') {
        const updated = await this.store.updateTask(ctx, taskId, 'leased', { fencingToken: grant.lease.fencingToken }, this.clock.now().toISOString());
        if (!updated) throw new PlatformError('BUSY', `task ${taskId} changed concurrently`, 'CONCURRENT_MODIFICATION');
        return { task: updated, lease: grant.lease };
      }
      const updated = await this.transitionTask(tenantId, taskId, 'leased', {
        actor: { kind: 'orchestrator', id: 'scheduler' }, fencingToken: grant.lease.fencingToken, reason: task.status === 'recovering' ? 'reconciled_new_lease' : task.status === 'needs_fix' ? 'repair_claimed' : 'worker_claimed',
      }, ctx);
      return { task: updated, lease: grant.lease };
    }, outer);
  }

  /**
   * Agent self-delegation (orchestrator wil-delegation, WorkService.AddDelegatedTask): registers a child task of the
   * parent's plan in status `ready` (leasable by ClaimTask). The sealed descriptor and its profileHash are NOT touched
   * (re-planning stays human-gated); the parent link + delegation metadata live in the task contract
   * (`contract.delegation`). The task id is derived from (work item, idempotency key) ⇒ replays return the same task
   * (`created: false`). Defence in depth (the orchestrator validated first): the parent must be an active task of the
   * work item, the child's side-effect class may not exceed the parent's and its paths must stay within the parent's.
   */
  addDelegatedTask(tenantId: string, input: DelegatedTaskInput, actor: Actor, outer?: TxContext): Promise<{ task: TaskRecord; created: boolean }> {
    return this.store.runInTx(tenantId, async (ctx) => {
      for (const k of ['workItemId', 'parentTaskId', 'delegationId', 'idempotencyKey'] as const) {
        if (!input[k]?.trim()) throw new PlatformError('BAD_INPUT', `${k} is required for a delegated task`, 'INVALID_DELEGATION');
      }
      const taskId = delegatedTaskId(input.workItemId, input.idempotencyKey);
      const existing = await this.store.getTask(ctx, taskId);
      if (existing) {
        const link = delegationOf(existing);
        if (existing.workItemId !== input.workItemId || link?.parentTaskId !== input.parentTaskId) throw new PlatformError('BAD_INPUT', `idempotency key already used for another delegation (${taskId})`, 'IDEMPOTENCY_CONFLICT');
        return { task: existing, created: false };
      }
      const parent = await this.store.getTask(ctx, input.parentTaskId);
      if (!parent || parent.workItemId !== input.workItemId) throw new PlatformError('NOT_FOUND', `parent task ${input.parentTaskId} not found in work item ${input.workItemId}`, 'NOT_FOUND');
      if (TASK_TERMINAL.has(parent.status)) throw new PlatformError('BAD_INPUT', `parent task ${parent.taskId} is ${parent.status}; only an active task can delegate`, 'INVALID_DELEGATION');
      const wf = await this.store.getWorkflow(ctx, parent.workflowId);
      if (!wf || (wf.status !== 'sealed' && wf.status !== 'running')) throw new PlatformError('BAD_INPUT', `plan ${parent.workflowId} is ${wf?.status ?? 'missing'}; delegation needs a live plan`, 'INVALID_DELEGATION');
      const se = input.sideEffectClass ?? 'SE1';
      if (SE_RANK[se] > SE_RANK[parent.sideEffectClass]) throw new PlatformError('BAD_INPUT', `delegated side-effect class ${se} exceeds the parent's ${parent.sideEffectClass}`, 'INVALID_DELEGATION');
      const paths = [...new Set((input.ownershipPaths ?? []).map((p) => p.trim()).filter(Boolean))];
      const outside = parent.ownershipPaths.length ? paths.filter((p) => !parent.ownershipPaths.some((q) => pathWithin(p, q))) : [];
      if (outside.length) throw new PlatformError('BAD_INPUT', `delegated ownership paths outside the parent's: ${outside.join(', ')}`, 'INVALID_DELEGATION');
      const nodeId = `delegated:${input.delegationId}`;
      if ((await this.store.listTasks(ctx, wf.workflowId)).some((t) => t.nodeId === nodeId)) throw new PlatformError('BAD_INPUT', `delegation ${input.delegationId} is already registered under another idempotency key`, 'IDEMPOTENCY_CONFLICT');
      const nn = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
      const b = input.budget ?? {};
      const task: TaskRecord = {
        taskId, tenantId, workflowId: wf.workflowId, workItemId: input.workItemId, nodeId, title: (input.title?.trim() || `delegated by ${parent.taskId}`).slice(0, 500),
        nodeKind: 'agent', sideEffectClass: se, effectPolicy: parent.effectPolicy,
        contract: { delegation: { parentTaskId: parent.taskId, delegationId: input.delegationId, depth: Math.max(1, Math.trunc(input.depth ?? 1)), idempotencyKey: input.idempotencyKey, requestedBy: input.requestedBy ?? actorRef(actor) } },
        status: 'ready', verificationStatus: 'unverified', attempt: 0, maxAttempts: parent.maxAttempts,
        budget: { tokens: Math.trunc(nn(b.tokens)), usd: nn(b.usd), wallClockSec: Math.trunc(nn(b.wallClockSec)), toolCalls: Math.trunc(nn(b.toolCalls)) }, spent: {},
        ownershipPaths: paths, priority: parent.priority, blocked: false, dependsOn: [], acceptanceRefs: [], updatedAt: this.clock.now().toISOString(),
      };
      if (input.role?.trim()) task.role = input.role.trim();
      await this.store.insertTasks(ctx, [task]);
      await this.events.emit({
        eventType: 'task.delegated_registered', tenantId, workItemId: input.workItemId, taskId, actor: actorRef(actor),
        payload: { parentTaskId: parent.taskId, delegationId: input.delegationId, workflowId: wf.workflowId, profileHash: wf.profileHash, role: task.role ?? null, depth: (task.contract as DelegationContract).delegation.depth,
          sideEffectClass: se, ownershipPaths: paths, budget: task.budget, requestedBy: input.requestedBy ?? null },
        idempotencyKey: `task.delegated_registered:${taskId}`,
      }, ctx);
      return { task, created: true };
    }, outer);
  }

  recoverExpiredLeases(tenantId: string, outer?: TxContext): Promise<TaskRecord[]> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const out: TaskRecord[] = [];
      for (const l of await this.leases.expireDue(tenantId, ctx)) {
        const t = await this.store.getTask(ctx, l.taskId);
        if (t?.status === 'running') out.push(await this.transitionTask(tenantId, t.taskId, 'recovering', { actor: { kind: 'system', id: 'lease-reaper' }, reason: 'lease_expired' }, ctx));
      }
      return out;
    }, outer);
  }
}
