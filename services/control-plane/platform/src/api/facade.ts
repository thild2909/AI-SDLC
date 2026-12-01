/**
 * Read models + human actions behind REST /v1 and tRPC (one implementation, two transports). Shapes follow
 * aeip/packages/api-client/src/schemas.ts (camelCase, `{items, nextCursor}`, inbox union by kind). Decorator-free:
 * the tRPC router type (consumed by the console) is inferred from this class.
 */
import type { z } from 'zod';
import { PlatformError } from '../common/errors.js';
import type { Principal } from '../common/tx.js';
import { hashObject, newId, paginate } from '../common/util.js';
import type { RequestIdempotencyStore } from '../work/request-idempotency.js';
import type { PgEventStore } from '../events/event-store.js';
import type { EvidenceService } from '../evidence/evidence.service.js';
import type { FindingsService } from '../evidence/findings.js';
import { requiredApprovals, principalRef, type InboxService } from '../inbox/inbox.service.js';
import type { ApprovalPackage, EscalationPayload, InboxItem, QuestionPayload } from '../inbox/types.js';
import type { AuditService } from '../kpi/audit.service.js';
import type { KpiService } from '../kpi/kpi.service.js';
import type { LifecycleService } from '../lifecycle/lifecycle.service.js';
import type { PolicyService } from '../policy/policy.service.js';
import type { ProjectService } from '../work/projects.service.js';
import type { SpecService } from '../work/specs.service.js';
import type { TaskRecord, WorkItemRecord } from '../work/types.js';
import type { WorkItemService } from '../work/work-items.service.js';
import type { WorkflowService } from '../work/workflows.service.js';
import * as S from './schemas.js';

export interface FacadeDeps {
  projects: ProjectService; workItems: WorkItemService; specs: SpecService; workflows: WorkflowService; evidence: EvidenceService; inbox: InboxService;
  policy: PolicyService; kpi: KpiService; audit: AuditService; lifecycle: LifecycleService; events: PgEventStore;
  /** Client idempotency keys for create APIs (workItems.create `idempotencyKey`); absent ⇒ keys are ignored. */
  idempotency?: RequestIdempotencyStore;
  /** Findings lifecycle (0027); absent ⇒ findings endpoints answer NOT_FOUND. */
  findings?: FindingsService;
}
export interface Caller { tenantId: string; principal: Principal; roles: string[] }

const taskSummary = (t: TaskRecord) => ({ taskId: t.taskId, nodeId: t.nodeId, title: t.title, role: t.role ?? null, status: t.status, verificationStatus: t.verificationStatus, proofLevel: t.proofLevel ?? null, sideEffectClass: t.sideEffectClass });
const workItemView = (w: WorkItemRecord) => ({ ...w, ambiguityScore: w.ambiguityScore ?? null, autopilot: w.autopilot === true, autopilotBy: w.autopilotBy ?? null, autopilotSince: w.autopilotSince ?? null });

export class ApiFacade {
  constructor(private readonly d: FacadeDeps) {}

  // ------------------------------------------------------------------ projects
  createProject(c: Caller, input: z.infer<typeof S.CreateProjectInput>) { return this.d.projects.create(c.tenantId, input, principalRef(c.principal)); }
  async listProjects(c: Caller) { return { items: await this.d.projects.list(c.tenantId), nextCursor: null as string | null }; }
  getProject(c: Caller, id: string) { return this.d.projects.require(c.tenantId, id); }
  addRepository(c: Caller, projectId: string, input: z.infer<typeof S.AddRepositoryInput>) { return this.d.projects.addRepository(c.tenantId, projectId, input, principalRef(c.principal)); }
  /** Repositories connected to a project (NOT_FOUND for an unknown project, so an empty list always means "none connected"). */
  async listRepositories(c: Caller, projectId: string) {
    await this.d.projects.require(c.tenantId, projectId);
    return { items: await this.d.projects.repositories(c.tenantId, projectId) };
  }

  // ------------------------------------------------------------------ work items
  async listWorkItems(c: Caller, q: z.infer<typeof S.ListWorkItemsQuery>) {
    const all = await this.d.workItems.list(c.tenantId, { ...(q.projectId ? { projectId: q.projectId } : {}), ...(q.status ? { status: q.status } : {}), ...(q.riskTier ? { riskTier: q.riskTier } : {}) });
    const page = paginate(all, q.cursor, q.limit);
    return { items: page.items.map(workItemView), nextCursor: page.nextCursor };
  }

  async workItemDetail(c: Caller, workItemId: string) {
    const wi = await this.d.workItems.get(c.tenantId, workItemId);
    const timeline = (await this.d.events.query(c.tenantId, { workItemId })).filter((e) => e.eventType === 'work_item.created' || e.eventType === 'work_item.state_changed').map((e) => {
      const p = e.payload as { from?: string; to?: string; reason?: string };
      return { from: e.eventType === 'work_item.created' ? null : (p.from ?? null), to: e.eventType === 'work_item.created' ? 'intake' : (p.to ?? ''), at: e.occurredAt, actor: e.actor, reason: p.reason ?? null };
    });
    const specRec = await this.d.specs.specOfWorkItem(c.tenantId, workItemId);
    const spec = specRec ? {
      specId: specRec.specId, currentVersion: specRec.currentVersion, lifecycleMode: specRec.lifecycleMode,
      versions: (await this.d.specs.listVersions(c.tenantId, specRec.specId)).map((v) => ({ version: v.version, status: v.status, contentHash: v.contentHash, approvedBy: v.approvedBy ?? null, approvedAt: v.approvedAt ?? null })),
    } : null;
    const wf = await this.d.workflows.workflowOfWorkItem(c.tenantId, workItemId);
    const tasks = wf ? (await this.d.workflows.listTasks(c.tenantId, wf.workflowId)).map(taskSummary) : [];
    return { ...workItemView(wi), timeline, spec, planId: wf?.workflowId ?? null, tasks };
  }

  /**
   * Create a work item. With `idempotencyKey` (and the idempotency store wired) a retried create returns the work item
   * the first request created (`replayed: true`) — tenant-scoped, unique per (tenant, key); the same key with a
   * different request body is a CONFLICT (IDEMPOTENCY_KEY_REUSED).
   */
  async createWorkItem(c: Caller, input: z.infer<typeof S.CreateWorkItemInput>) {
    const { idempotencyKey, ...req } = input;
    if (!idempotencyKey || !this.d.idempotency) return { ...(await this.intakeWorkItem(c, req)), replayed: false };
    const requestHash = hashObject(req);
    const fresh = newId('wi');
    const claim = await this.d.idempotency.claim(c.tenantId, 'work_items.create', idempotencyKey, { resourceId: fresh, requestHash, createdBy: principalRef(c.principal) });
    if (claim.claimed) return { ...(await this.intakeWorkItem(c, req, fresh)), replayed: false };
    if (claim.existing.requestHash !== requestHash) throw new PlatformError('CONFLICT', `idempotency key '${idempotencyKey}' was already used for a different work item request`, 'IDEMPOTENCY_KEY_REUSED');
    const id = claim.existing.resourceId;
    const replay = async () => ({ ...(await this.workItemDetail(c, id)), orchestration: null, replayed: true });
    try { return await replay(); } catch (e) {
      if ((e as { code?: string }).code !== 'NOT_FOUND') throw e;
    }
    // the first request claimed the key but has not created the item (still in flight, or it failed): create it under the claimed id
    try { return { ...(await this.intakeWorkItem(c, req, id)), replayed: false }; } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'BUSY' || code === '23505') return replay(); // lost the race to the in-flight first request
      throw e;
    }
  }

  private async intakeWorkItem(c: Caller, input: Omit<z.infer<typeof S.CreateWorkItemInput>, 'idempotencyKey'>, workItemId?: string) {
    const r = await this.d.lifecycle.intake(c.tenantId, c.principal, {
      ...(workItemId ? { workItemId } : {}),
      projectId: input.projectId, kind: input.kind, title: input.title, ...(input.description ? { description: input.description } : {}), ...(input.riskTier ? { riskTier: input.riskTier } : {}),
      ...(input.autonomy ? { autonomy: input.autonomy } : {}), ...(input.autopilot ? { autopilot: true } : {}), ...(input.touchedPaths ? { touchedPaths: input.touchedPaths } : {}), ...(input.repoRef ? { repoRef: input.repoRef } : {}), ...(input.baseCommit ? { baseCommit: input.baseCommit } : {}),
    });
    return { ...(await this.workItemDetail(c, r.workItem.workItemId)), orchestration: r.orchestration };
  }
  async cancelWorkItem(c: Caller, id: string, reason: string) { await this.d.lifecycle.cancelWorkItem(c.tenantId, id, c.principal, S.CancelReason.parse(reason)); return this.workItemDetail(c, id); }
  /** Autopilot on/off (console Autonomous mode); autopilot_by = the caller. Event `work_item.autopilot_changed`. */
  async setAutopilot(c: Caller, id: string, enabled: boolean) {
    await this.d.workItems.setAutopilot(c.tenantId, id, enabled, principalRef(c.principal), { kind: c.principal.kind === 'human' ? 'human' : 'system', id: c.principal.id });
    return this.workItemDetail(c, id);
  }
  async startWorkItem(c: Caller, id: string) { const o = await this.d.lifecycle.submit(c.tenantId, id, c.principal); return { ...(await this.workItemDetail(c, id)), orchestration: o }; }

  // ------------------------------------------------------------------ clarification
  question(i: InboxItem) {
    const q = i.payload as QuestionPayload;
    const label = q.options?.find((o) => o.id === i.response?.optionId)?.label;
    return {
      questionId: i.itemId, workItemId: i.workItemId ?? null, taskId: i.taskId ?? null, text: q.question, options: q.options ?? [], recommendedOptionId: q.recommendedOptionId ?? null,
      recommendationRationale: q.recommendationRationale ?? null, blocking: q.blocking ?? true, status: i.status === 'open' ? ('open' as const) : i.status === 'expired' ? ('expired' as const) : i.status === 'cancelled' ? ('cancelled' as const) : ('answered' as const),
      answer: i.response ? [label, i.response.text].filter(Boolean).join(': ') || null : null, createdAt: i.createdAt,
    };
  }
  async listQuestions(c: Caller, workItemId: string) {
    await this.d.workItems.get(c.tenantId, workItemId);
    return { items: (await this.d.inbox.list(c.tenantId, { workItemId, kind: 'question' })).map((i) => this.question(i)), nextCursor: null as string | null };
  }
  async answerQuestion(c: Caller, questionId: string, input: z.infer<typeof S.AnswerInput>) {
    await this.d.lifecycle.decide(c.tenantId, questionId, c.principal, { decision: 'answer', ...(input.optionId ? { optionId: input.optionId } : {}), ...(input.answer ? { answer: input.answer } : {}) });
    return this.question(await this.d.inbox.getItem(c.tenantId, questionId));
  }

  // ------------------------------------------------------------------ specs
  async specVersion(c: Caller, specId: string, version: number) {
    const v = await this.d.specs.getVersion(c.tenantId, specId, version);
    const amendments = (await this.d.specs.listAmendments(c.tenantId, specId)).filter((a) => a.toVersion === version || a.fromVersion === version);
    return { ...v, approvedBy: v.approvedBy ?? null, approvedAt: v.approvedAt ?? null, replayScore: v.replayScore ?? null, amendments };
  }
  async draftSpec(c: Caller, workItemId: string, input: z.infer<typeof S.DraftSpecInput>) {
    const actor = { kind: 'human' as const, id: c.principal.id };
    const existing = await this.d.specs.specOfWorkItem(c.tenantId, workItemId);
    const v = existing ? await this.d.specs.createVersion(c.tenantId, existing.specId, input.body, actor) : await this.d.specs.createSpec(c.tenantId, { workItemId, lifecycleMode: input.lifecycleMode, body: input.body, createdBy: actor });
    return this.specVersion(c, v.specId, v.version);
  }
  async updateSpecVersion(c: Caller, specId: string, version: number, input: z.infer<typeof S.UpdateSpecInput>) { await this.d.specs.updateDraft(c.tenantId, specId, version, input.body); return this.specVersion(c, specId, version); }
  async approveSpec(c: Caller, specId: string, version: number) { const r = await this.d.lifecycle.approveSpec(c.tenantId, specId, version, c.principal); return { ...(await this.specVersion(c, specId, version)), signalled: r.signalled }; }
  async amendSpec(c: Caller, specId: string, input: z.infer<typeof S.AmendmentInput>) {
    const base = await this.d.specs.getVersion(c.tenantId, specId, input.fromVersion);
    const before = base.body.acceptanceCriteria.find((a) => a.acId === input.acId);
    if (!before) throw new PlatformError('NOT_FOUND', `AC ${input.acId} not in version ${input.fromVersion}`);
    const after = input.remove ? null : (input.after ?? { ...before, statement: input.afterText! });
    return (await this.d.specs.amendAcceptanceCriterion(c.tenantId, specId, { acId: input.acId, after, reason: input.reason, approvedBy: principalRef(c.principal) })).amendment;
  }

  // ------------------------------------------------------------------ plans & tasks
  async planView(c: Caller, planId: string) {
    const wf = await this.d.workflows.getWorkflow(c.tenantId, planId);
    if (!wf) throw new PlatformError('NOT_FOUND', `plan ${planId} not found`);
    const tasks = await this.d.workflows.listTasks(c.tenantId, planId);
    const approval = await this.d.workflows.planApproval(c.tenantId, planId);
    return {
      planId: wf.workflowId, workItemId: wf.workItemId, status: wf.status, profileHash: wf.profileHash, descriptor: wf.descriptor, specId: wf.specId, specVersion: wf.specVersion,
      approval: approval ?? null, nodeStatus: Object.fromEntries(tasks.map((t) => [t.nodeId, { taskId: t.taskId, status: t.status, verificationStatus: t.verificationStatus }])),
    };
  }
  async planOfWorkItem(c: Caller, workItemId: string) {
    const wf = await this.d.workflows.workflowOfWorkItem(c.tenantId, workItemId);
    if (!wf) throw new PlatformError('NOT_FOUND', `work item ${workItemId} has no plan yet`);
    return this.planView(c, wf.workflowId);
  }
  async approvePlan(c: Caller, planId: string, profileHash?: string) { await this.d.lifecycle.approvePlan(c.tenantId, planId, c.principal, profileHash); return this.planView(c, planId); }

  async task(c: Caller, taskId: string) {
    const t = await this.d.workflows.getTask(c.tenantId, taskId);
    const lease = await this.d.workflows.lease(c.tenantId, taskId);
    return {
      taskId: t.taskId, workflowId: t.workflowId, workItemId: t.workItemId, nodeId: t.nodeId, nodeKind: t.nodeKind, role: t.role ?? null, title: t.title, sideEffectClass: t.sideEffectClass,
      status: t.status, verificationStatus: t.verificationStatus, proofLevel: t.proofLevel ?? null, attempt: t.attempt, maxAttempts: t.maxAttempts, budget: t.budget, spent: t.spent,
      ownershipPaths: t.ownershipPaths, acceptanceRefs: t.acceptanceRefs, dependsOn: t.dependsOn, updatedAt: t.updatedAt, fencingToken: t.fencingToken ?? null, gateSummary: t.gateSummary ?? null,
      contract: t.contract ?? null, lease: lease ? { holder: lease.holder, fencingToken: lease.fencingToken, expiresAt: lease.expiresAt } : null,
    };
  }
  async taskEvents(c: Caller, taskId: string, after = 0) {
    await this.d.workflows.getTask(c.tenantId, taskId);
    return { items: await this.d.events.query(c.tenantId, { taskId, afterSeq: after, limit: 500 }) };
  }
  async steer(c: Caller, taskId: string, input: z.infer<typeof S.SteerInput>) { await this.d.lifecycle.steer(c.tenantId, taskId, c.principal, input.message, input.reason); return this.task(c, taskId); }

  // ------------------------------------------------------------------ inbox
  async inboxItem(c: Caller, i: InboxItem) {
    const base = { inboxItemId: i.itemId, title: i.title, workItemId: i.workItemId ?? null, taskId: i.taskId ?? null, createdAt: i.createdAt, slaDueAt: i.slaDueAt, expiresAt: i.expiresAt, escalationLevel: i.escalationLevel,
      status: i.status === 'open' ? ('open' as const) : i.status === 'expired' ? ('expired' as const) : i.status === 'cancelled' ? ('cancelled' as const) : ('decided' as const) };
    if (i.kind === 'question') return { ...base, kind: 'question' as const, question: this.question(i) };
    if (i.kind === 'escalation') {
      const e = i.payload as EscalationPayload;
      return { ...base, kind: 'escalation' as const, escalation: { reason: e.reason, summary: e.reason.slice(0, 300), source: e.source, attributionId: e.attributionId ?? null, options: e.options, recommendedOptionId: e.recommendedOptionId ?? null, diagnosis: e.diagnosis ?? null } };
    }
    const a = await this.d.inbox.getApproval(c.tenantId, i.approvalId!);
    if (!a) throw new PlatformError('NOT_FOUND', `approval ${i.approvalId} not found`);
    const p = i.payload as ApprovalPackage;
    const decisions = await this.d.inbox.listDecisions(c.tenantId, a.approvalId);
    const { package: _pkg, recordHash: _r, ...approval } = a;
    return {
      ...base, kind: 'approval' as const, approval,
      package: { packageHash: a.packageHash, summary: p.impact.summary, diff: p.diffRef ?? null, evidenceIds: p.evidenceIds, riskTier: p.risk?.tier ?? null, rollbackPlan: p.rollbackPlan ?? null, action: p.action, sideEffectClass: p.sideEffectClass, affectedComponents: p.impact.affectedComponents, blastRadius: p.impact.blastRadius ?? null,
        // what is being approved (e.g. a spec drafted by the AI service: goal, acceptance criteria, non-goals, replay
        // score) — without it approvers decide blind. Tenant data, shown to callers who may read the inbox.
        details: (p.details ?? null) as Record<string, unknown> | null },
      requiresTwoPerson: requiredApprovals(a.sideEffectClass, a.package) === 2, approvalsSoFar: decisions.filter((x) => x.decision === 'approved').map((x) => x.approver),
    };
  }
  async listInbox(c: Caller, q: z.infer<typeof S.ListInboxQuery>) {
    let items = await this.d.inbox.list(c.tenantId, { ...(q.kind ? { kind: q.kind } : {}), ...(q.status === 'open' || q.status === 'expired' || q.status === 'cancelled' ? { status: q.status } : {}) });
    if (q.status === 'decided') items = items.filter((i) => i.status === 'answered' || i.status === 'decided');
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const page = paginate(items, q.cursor, q.limit);
    return { items: await Promise.all(page.items.map((i) => this.inboxItem(c, i))), nextCursor: page.nextCursor };
  }
  decide(c: Caller, itemId: string, input: z.infer<typeof S.DecideInput>) {
    return this.d.lifecycle.decide(c.tenantId, itemId, c.principal, {
      decision: input.decision, ...(input.optionId ? { optionId: input.optionId } : {}), ...(input.answer ? { answer: input.answer } : {}), ...(input.rationale ? { rationale: input.rationale } : {}),
      ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}), ...(input.packageHash ? { packageHash: input.packageHash } : {}),
    });
  }

  // ------------------------------------------------------------------ evidence
  bundle(c: Caller, taskId: string) { return this.d.evidence.bundle(c.tenantId, taskId); }
  async evidence(c: Caller, evidenceId: string) {
    const e = await this.d.evidence.get(c.tenantId, evidenceId);
    if (!e) throw new PlatformError('NOT_FOUND', `evidence ${evidenceId} not found`);
    const [integrity, bindings] = await Promise.all([this.d.evidence.verify(c.tenantId, evidenceId), this.d.evidence.bindings(c.tenantId, { evidenceId, includeWithdrawn: true })]);
    return { ...e, integrity, bindings };
  }
  async traceability(c: Caller, workItemId: string) { await this.d.workItems.get(c.tenantId, workItemId); return this.d.evidence.traceability(c.tenantId, workItemId); }

  // ------------------------------------------------------------------ findings (0027: orthogonal disposition / verification, retests)
  private findingsSvc() { if (!this.d.findings) throw new PlatformError('NOT_FOUND', 'findings are not enabled'); return this.d.findings; }
  private actorOf(c: Caller) { return { kind: c.principal.kind === 'service' ? 'system' as const : c.principal.kind, id: c.principal.id }; }
  async listFindings(c: Caller, workItemId: string) { await this.d.workItems.get(c.tenantId, workItemId); return { items: await this.findingsSvc().list(c.tenantId, workItemId), nextCursor: null as string | null }; }
  async reportFinding(c: Caller, workItemId: string, input: z.infer<typeof S.ReportFindingInput>) {
    await this.d.workItems.get(c.tenantId, workItemId);
    const { taskId, fingerprint, acceptanceRefs, publication, ...rest } = input;
    return this.findingsSvc().report(c.tenantId, { ...rest, workItemId, ...(taskId ? { taskId } : {}), ...(fingerprint ? { fingerprint } : {}), ...(acceptanceRefs ? { acceptanceRefs } : {}), ...(publication ? { publication } : {}) }, this.actorOf(c));
  }
  async finding(c: Caller, findingId: string) {
    const f = await this.findingsSvc().get(c.tenantId, findingId);
    if (!f) throw new PlatformError('NOT_FOUND', `finding ${findingId} not found`);
    return { ...f, retests: await this.findingsSvc().retests(c.tenantId, findingId) };
  }
  recordRetest(c: Caller, findingId: string, input: z.infer<typeof S.RecordRetestInput>) {
    const { commitSha, runAt, ...rest } = input;
    return this.findingsSvc().recordRetest(c.tenantId, findingId, { ...rest, ...(commitSha ? { commitSha } : {}), ...(runAt ? { runAt } : {}) }, this.actorOf(c));
  }
  setFindingDisposition(c: Caller, findingId: string, input: z.infer<typeof S.SetFindingDispositionInput>) {
    return this.findingsSvc().setDisposition(c.tenantId, findingId, { disposition: input.disposition, ...(input.reason ? { reason: input.reason } : {}) }, this.actorOf(c));
  }
  evaluateTaskGates(c: Caller, taskId: string, input: z.infer<typeof S.EvaluateGatesInput>) {
    return this.d.evidence.evaluateGates(c.tenantId, { taskId }, { ...(input.gates ? { gates: input.gates } : {}), ...(input.waivers ? { waivers: input.waivers } : {}) });
  }

  // ------------------------------------------------------------------ policy, metrics, audit
  policyBundle(c: Caller, bundle: string) { return this.d.policy.bundleView(c.tenantId, bundle); }
  putPolicySettings(c: Caller, bundle: string, input: z.infer<typeof S.PutPolicyInput>) { return this.d.policy.putSettings(c.tenantId, bundle, input.settings, principalRef(c.principal), input.expectedVersion); }
  async policyDecisions(c: Caller, q: z.infer<typeof S.DecisionsQuery>) {
    return { items: await this.d.policy.listDecisions(c.tenantId, { ...(q.sessionId ? { sessionId: q.sessionId } : {}), ...(q.verdict ? { verdict: q.verdict } : {}), ...(q.limit ? { limit: q.limit } : {}) }) };
  }
  kpi(c: Caller, q: z.infer<typeof S.KpiQuery>) { return this.d.kpi.report(c.tenantId, q.scope, { ...(q.from ? { from: q.from } : {}), ...(q.to ? { to: q.to } : {}) }); }
  reconstruct(c: Caller, executionId: string) { return this.d.audit.reconstruct(c.tenantId, executionId); }

  // ------------------------------------------------------------------ outbox dead-letter queue (admin)
  async listDeadLetters(c: Caller, q: z.infer<typeof S.DeadLettersQuery>) {
    return { items: await this.d.events.listDeadLetters(c.tenantId, { pendingOnly: q.status !== 'all', ...(q.limit ? { limit: q.limit } : {}) }), nextCursor: null as string | null };
  }
  async requeueDeadLetter(c: Caller, dlqId: number) {
    let r;
    try { r = await this.d.events.requeueDeadLetter(c.tenantId, dlqId, principalRef(c.principal)); } catch (e) {
      if ((e as { code?: string }).code === 'ALREADY_REQUEUED') throw new PlatformError('CONFLICT', (e as Error).message, 'ALREADY_REQUEUED');
      throw e;
    }
    if (!r) throw new PlatformError('NOT_FOUND', `dead letter ${dlqId} not found`, 'NOT_FOUND');
    return { ...r.dlq, requeuedOutboxId: r.outboxId };
  }
}

export type ApiFacadeType = ApiFacade;
