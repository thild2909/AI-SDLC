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
import type { ChatPut, ChatThreadService } from '../work/chats.service.js';
import type { ProjectPurgeService } from '../work/project-purge.js';
import type { SpecService } from '../work/specs.service.js';
import type { TaskRecord, WorkItemRecord } from '../work/types.js';
import type { WorkItemService } from '../work/work-items.service.js';
import type { WorkflowService } from '../work/workflows.service.js';
import type { BacklogNode, BacklogService } from '../backlog/backlog.service.js';
import type { AttachmentRecord } from '../backlog/store.js';
import { childDescription, toValueScore, type DecompositionRecord, type DecompositionService } from '../backlog/decompose.js';
import * as S from './schemas.js';

export interface FacadeDeps {
  projects: ProjectService; workItems: WorkItemService; specs: SpecService; workflows: WorkflowService; evidence: EvidenceService; inbox: InboxService;
  policy: PolicyService; kpi: KpiService; audit: AuditService; lifecycle: LifecycleService; events: PgEventStore;
  /** Client idempotency keys for create APIs (workItems.create `idempotencyKey`); absent ⇒ keys are ignored. */
  idempotency?: RequestIdempotencyStore;
  /** Findings lifecycle (0027); absent ⇒ findings endpoints answer NOT_FOUND. */
  findings?: FindingsService;
  /** Product backlog (0037): dependencies, attachments, tree / rollups; absent ⇒ backlog endpoints answer NOT_FOUND. */
  backlog?: BacklogService;
  /** Product Agent backlog decomposition (0041); absent ⇒ decomposition endpoints answer NOT_FOUND. */
  decompositions?: DecompositionService;
  /** Workspace conversations (0065); absent ⇒ chats endpoints answer NOT_FOUND. */
  chats?: ChatThreadService;
}
export interface Caller { tenantId: string; principal: Principal; roles: string[] }

const taskSummary = (t: TaskRecord) => ({ taskId: t.taskId, nodeId: t.nodeId, title: t.title, description: t.description ?? null, role: t.role ?? null, status: t.status, verificationStatus: t.verificationStatus, proofLevel: t.proofLevel ?? null, sideEffectClass: t.sideEffectClass });
const workItemView = (w: WorkItemRecord) => ({ ...w, ambiguityScore: w.ambiguityScore ?? null, autopilot: w.autopilot === true, autopilotBy: w.autopilotBy ?? null, autopilotSince: w.autopilotSince ?? null,
  level: w.level ?? ('story' as const), parentWorkItemId: w.parentWorkItemId ?? null, priority: w.priority ?? null, valueScore: w.valueScore ?? null });
const decompositionView = (r: DecompositionRecord) => ({
  proposalId: r.proposalId, workItemId: r.workItemId, status: r.status, childLevel: r.childLevel, decidedBy: r.decidedBy, agentRunId: r.agentRunId,
  items: r.items, notes: r.notes, createdBy: r.createdBy, createdAt: r.createdAt, decidedByPrincipal: r.decidedByPrincipal, decidedAt: r.decidedAt, createdItems: r.createdItems,
});
/** Attachment metadata (never the extracted text, which `attachment` returns on request). */
const attachmentView = (a: AttachmentRecord) => ({
  attachmentId: a.attachmentId, workItemId: a.workItemId, filename: a.filename, contentType: a.contentType, sourceKind: a.sourceKind, sizeBytes: a.sizeBytes, sha256: a.sha256,
  textExtracted: a.textExtracted, textSource: a.textSource ?? null, extractedChars: a.extractedChars, extractionNote: a.extractionNote ?? null, uploadedBy: a.uploadedBy, createdAt: a.createdAt,
});
export interface BacklogNodeView { item: ReturnType<typeof workItemView>; level: BacklogNode['level']; dependsOn: string[]; rollup: BacklogNode['rollup']; children: BacklogNodeView[] }
const nodeView = (n: BacklogNode): BacklogNodeView => ({ item: workItemView(n.item), level: n.level, dependsOn: n.dependsOn, rollup: n.rollup, children: n.children.map(nodeView) });

export class ApiFacade {
  constructor(private readonly d: FacadeDeps) {}

  /** Project deletion (work/project-purge.module.ts attaches it; absent ⇒ deleting answers UNAVAILABLE). */
  private purge?: ProjectPurgeService;
  attachProjectPurge(p: ProjectPurgeService) { this.purge = p; }

  // ------------------------------------------------------------------ workspace conversations (private to their owner)
  private chatStore() { if (!this.d.chats) throw new PlatformError('NOT_FOUND', 'conversation storage is not enabled'); return this.d.chats; }
  private chatOwner(c: Caller) { return `${c.principal.kind}:${c.principal.id}`; }
  async listChats(c: Caller, limit: number) { return { items: await this.chatStore().list(c.tenantId, this.chatOwner(c), limit) }; }
  async getChats(c: Caller, ids: string[]) { return { items: await this.chatStore().get(c.tenantId, this.chatOwner(c), ids) }; }
  putChat(c: Caller, chat: ChatPut) { return this.chatStore().put(c.tenantId, this.chatOwner(c), chat); }
  removeChat(c: Caller, id: string) { return this.chatStore().remove(c.tenantId, this.chatOwner(c), id); }

  // ------------------------------------------------------------------ projects
  createProject(c: Caller, input: z.infer<typeof S.CreateProjectInput>) { return this.d.projects.create(c.tenantId, input, principalRef(c.principal)); }
  async listProjects(c: Caller) { return { items: await this.d.projects.list(c.tenantId), nextCursor: null as string | null }; }
  getProject(c: Caller, id: string) { return this.d.projects.require(c.tenantId, id); }
  updateProject(c: Caller, id: string, input: z.infer<typeof S.UpdateProjectInput>) { return this.d.projects.update(c.tenantId, id, input, principalRef(c.principal)); }
  /** Starts (or resumes) the deletion of a project and everything it created; `confirmName` must equal its name. */
  deleteProject(c: Caller, id: string, confirmName: string) {
    if (!this.purge) throw new PlatformError('UPSTREAM_BROKEN', 'project deletion is not available on this platform', 'PURGE_UNAVAILABLE');
    return this.purge.start(c.tenantId, c.principal, id, confirmName);
  }
  /** Deletion progress (null when no deletion runs in this platform process). */
  async projectDeletion(c: Caller, id: string) {
    const v = this.purge?.status(c.tenantId, id) ?? null;
    if (v) return v;
    const p = await this.d.projects.get(c.tenantId, id);
    return p?.status === 'deleting' ? { projectId: id, name: p.name, status: 'running' as const, startedAt: null, finishedAt: null, steps: [], warnings: [], error: null } : null;
  }
  addRepository(c: Caller, projectId: string, input: z.infer<typeof S.AddRepositoryInput>) { return this.d.projects.addRepository(c.tenantId, projectId, input, principalRef(c.principal)); }
  /** Repositories connected to a project (NOT_FOUND for an unknown project, so an empty list always means "none connected"). */
  async listRepositories(c: Caller, projectId: string) {
    await this.d.projects.require(c.tenantId, projectId);
    return { items: await this.d.projects.repositories(c.tenantId, projectId) };
  }

  // ------------------------------------------------------------------ work items
  async listWorkItems(c: Caller, q: z.infer<typeof S.ListWorkItemsQuery>) {
    const all = await this.d.workItems.list(c.tenantId, { ...(q.projectId ? { projectId: q.projectId } : {}), ...(q.status ? { status: q.status } : {}), ...(q.riskTier ? { riskTier: q.riskTier } : {}),
      ...(q.level ? { level: q.level } : {}), ...(q.parentWorkItemId ? { parentWorkItemId: q.parentWorkItemId } : q.rootsOnly ? { parentWorkItemId: null } : {}) });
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
    return { ...workItemView(wi), timeline, spec, planId: wf?.workflowId ?? null, tasks, backlog: await this.backlogOf(c, wi) };
  }

  /** Backlog context of a work item: parent, dependencies (both directions), attachments, children + rollup for containers. */
  private async backlogOf(c: Caller, wi: WorkItemRecord) {
    const b = this.d.backlog;
    if (!b) return null;
    const [deps, attachments, children, parent] = await Promise.all([
      b.dependencies(c.tenantId, wi.workItemId), b.listAttachments(c.tenantId, wi.workItemId),
      (wi.level ?? 'story') === 'story' ? Promise.resolve([]) : this.d.workItems.list(c.tenantId, { parentWorkItemId: wi.workItemId }),
      wi.parentWorkItemId ? this.d.workItems.get(c.tenantId, wi.parentWorkItemId).catch(() => null) : Promise.resolve(null),
    ]);
    const rollup = (wi.level ?? 'story') === 'story' ? null : await b.rollup(c.tenantId, wi.workItemId);
    return {
      parent: parent ? { workItemId: parent.workItemId, title: parent.title, level: parent.level ?? 'story' } : null,
      dependsOn: deps.dependsOn, dependents: deps.dependents, attachments: attachments.map(attachmentView),
      children: children.map((w) => ({ workItemId: w.workItemId, title: w.title, level: w.level ?? 'story', status: w.status, priority: w.priority ?? null, valueScore: w.valueScore ?? null })),
      rollup,
    };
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
    const project = await this.d.projects.get(c.tenantId, input.projectId);
    if (project?.status === 'deleting') throw new PlatformError('BUSY', `project ${project.name} is being deleted`, 'PROJECT_DELETING');
    const attachments = input.attachments ?? [];
    const dependsOn = input.dependsOn ?? [];
    if ((attachments.length || dependsOn.length) && !this.d.backlog) throw new PlatformError('NOT_FOUND', 'the backlog module is not enabled', 'MODULE_MISSING');
    // validate requirement sources / dependencies before the work item exists (no half-created item on bad input)
    for (const a of attachments) this.d.backlog!.preflightUpload(a);
    if (dependsOn.length) await this.d.backlog!.preflightDependencies(c.tenantId, input.projectId, dependsOn);
    const backlog = { ...(input.level ? { level: input.level } : {}), ...(input.parentWorkItemId ? { parentWorkItemId: input.parentWorkItemId } : {}), ...(input.priority ? { priority: input.priority } : {}), ...(input.valueScore !== undefined ? { valueScore: input.valueScore } : {}) };
    const extra = { ...(input.touchedPaths ? { touchedPaths: input.touchedPaths } : {}), ...(input.repoRef ? { repoRef: input.repoRef } : {}), ...(input.baseCommit ? { baseCommit: input.baseCommit } : {}) };
    const r = await this.d.lifecycle.intake(c.tenantId, c.principal, {
      ...(workItemId ? { workItemId } : {}),
      projectId: input.projectId, kind: input.kind, title: input.title, ...(input.description ? { description: input.description } : {}), ...(input.riskTier ? { riskTier: input.riskTier } : {}),
      ...(input.autonomy ? { autonomy: input.autonomy } : {}), ...(input.autopilot ? { autopilot: true } : {}), ...extra,
      ...(Object.keys(backlog).length ? { backlog } : {}), ...(attachments.length || dependsOn.length || input.start === false ? { deferSubmit: true } : {}),
    });
    let orchestration = r.orchestration;
    if (attachments.length || dependsOn.length) {
      const id = r.workItem.workItemId;
      const actor = { kind: c.principal.kind === 'human' ? 'human' as const : 'system' as const, id: c.principal.id };
      if (dependsOn.length) await this.d.backlog!.setDependencies(c.tenantId, id, dependsOn, actor);
      for (const a of attachments) await this.d.backlog!.upload(c.tenantId, id, a, principalRef(c.principal));
      // stories go to the orchestrator once their requirement sources are attached (containers are never submitted)
      if ((r.workItem.level ?? 'story') === 'story' && input.start !== false) orchestration = await this.d.lifecycle.submitOrHold(c.tenantId, id, c.principal, extra);
    }
    return { ...(await this.workItemDetail(c, r.workItem.workItemId)), orchestration };
  }

  // ------------------------------------------------------------------ product backlog (0037)
  private backlogSvc() { if (!this.d.backlog) throw new PlatformError('NOT_FOUND', 'the backlog module is not enabled', 'MODULE_MISSING'); return this.d.backlog; }
  private actorOfCaller(c: Caller) { return { kind: c.principal.kind === 'human' ? 'human' as const : 'system' as const, id: c.principal.id }; }
  /** Re-parent, re-prioritise, replace dependencies, edit title / description (stories: only while in intake). */
  async updateWorkItem(c: Caller, id: string, input: z.infer<typeof S.UpdateWorkItemInput>) {
    const { dependsOn, parentWorkItemId, priority, valueScore, title, description } = input;
    await this.backlogSvc().update(c.tenantId, id, {
      ...(parentWorkItemId !== undefined ? { parentWorkItemId } : {}), ...(priority !== undefined ? { priority } : {}), ...(valueScore !== undefined ? { valueScore } : {}),
      ...(title !== undefined ? { title } : {}), ...(description !== undefined ? { description } : {}), ...(dependsOn ? { dependsOn } : {}),
    }, this.actorOfCaller(c));
    return this.workItemDetail(c, id);
  }
  async backlogTree(c: Caller, q: z.infer<typeof S.BacklogTreeQuery>) {
    const t = await this.backlogSvc().tree(c.tenantId, { ...(q.projectId ? { projectId: q.projectId } : {}), ...(q.rootId ? { rootId: q.rootId } : {}) });
    return { projectId: t.projectId, roots: t.roots.map(nodeView) };
  }
  async dependencies(c: Caller, id: string) { return this.backlogSvc().dependencies(c.tenantId, id); }
  async setDependencies(c: Caller, id: string, dependsOn: string[]) {
    await this.backlogSvc().setDependencies(c.tenantId, id, dependsOn, this.actorOfCaller(c));
    return this.backlogSvc().dependencies(c.tenantId, id);
  }
  async listAttachments(c: Caller, workItemId: string) { return { items: (await this.backlogSvc().listAttachments(c.tenantId, workItemId)).map(attachmentView), nextCursor: null as string | null }; }
  async uploadAttachment(c: Caller, workItemId: string, input: z.infer<typeof S.AttachmentUploadInput>) {
    return attachmentView(await this.backlogSvc().upload(c.tenantId, workItemId, input, principalRef(c.principal)));
  }
  /** Attachment metadata + its extracted plain text (null when the type was stored without text). */
  async attachment(c: Caller, attachmentId: string) {
    const a = await this.backlogSvc().attachment(c.tenantId, attachmentId);
    return { ...attachmentView(a), extractedText: a.extractedText ?? null };
  }
  async attachmentContent(c: Caller, attachmentId: string) {
    const r = await this.backlogSvc().attachmentContent(c.tenantId, attachmentId);
    return { attachmentId, filename: r.attachment.filename, contentType: r.attachment.contentType, contentBase64: Buffer.from(r.bytes).toString('base64') };
  }
  removeAttachment(c: Caller, attachmentId: string) { return this.backlogSvc().removeAttachment(c.tenantId, attachmentId, principalRef(c.principal)); }

  // ------------------------------------------------------------------ Product Agent decomposition (0041, human in the loop)
  private decompSvc() { if (!this.d.decompositions) throw new PlatformError('NOT_FOUND', 'backlog decomposition is not enabled', 'MODULE_MISSING'); return this.d.decompositions; }
  /** Asks the Product Agent to decompose an epic / feature; returns the stored proposal (nothing is created). */
  async decomposeWorkItem(c: Caller, id: string, input: z.infer<typeof S.DecomposeInput>) {
    return decompositionView(await this.decompSvc().propose(c.tenantId, principalRef(c.principal), id, { ...(input.maxItems ? { maxItems: input.maxItems } : {}), ...(input.childLevel ? { childLevel: input.childLevel } : {}) }));
  }
  async listDecompositions(c: Caller, id: string) { return { items: (await this.decompSvc().list(c.tenantId, id)).map(decompositionView), nextCursor: null as string | null }; }
  async getDecomposition(c: Caller, id: string, proposalId: string) { return decompositionView(await this.decompSvc().get(c.tenantId, id, proposalId)); }
  /**
   * Creates the selected proposal items as children of the epic / feature (in dependency order, through the normal
   * create path: stories are submitted per the usual rules, including the dependency hold) and closes the proposal.
   * Each created item is recorded immediately, so a retry after a failure never creates an item twice.
   */
  async acceptDecomposition(c: Caller, id: string, proposalId: string, input: z.infer<typeof S.AcceptDecompositionInput>) {
    const svc = this.decompSvc();
    return svc.withAcceptLock(proposalId, async () => {
      const { record, parent, plan } = await svc.planAccept(c.tenantId, id, proposalId, input.items);
      const created: Record<string, string> = { ...record.createdItems };
      const results: Array<{ ref: string; workItemId: string; title: string; droppedDependencies: string[]; orchestration: unknown }> = [];
      for (const p of plan) {
        const e = input.edits?.[p.item.ref] ?? {};
        const item = { ...p.item, ...(e.title ? { title: e.title } : {}), ...(e.description !== undefined ? { description: e.description } : {}) };
        const dependsOn = p.dependsOnRefs.map((r) => created[r]).filter((x): x is string => !!x);
        const r = await this.intakeWorkItem(c, {
          projectId: parent.projectId, kind: 'feature', title: item.title.slice(0, 500), description: childDescription(item, parent),
          level: record.childLevel, parentWorkItemId: id, priority: e.priority ?? item.priority, valueScore: e.valueScore ?? toValueScore(item.valueScore),
          ...(dependsOn.length ? { dependsOn } : {}), ...(input.start === false ? { start: false } : {}),
        });
        created[p.item.ref] = r.workItemId;
        await svc.recordCreated(c.tenantId, proposalId, p.item.ref, r.workItemId);
        results.push({ ref: p.item.ref, workItemId: r.workItemId, title: item.title, droppedDependencies: p.droppedDeps, orchestration: r.orchestration ?? null });
      }
      const closed = await svc.close(c.tenantId, id, proposalId, 'accepted', principalRef(c.principal));
      return { decomposition: decompositionView({ ...closed, createdItems: created }), created: results };
    });
  }
  async dismissDecomposition(c: Caller, id: string, proposalId: string) {
    return decompositionView(await this.decompSvc().close(c.tenantId, id, proposalId, 'dismissed', principalRef(c.principal)));
  }
  async cancelWorkItem(c: Caller, id: string, reason: string) { await this.d.lifecycle.cancelWorkItem(c.tenantId, id, c.principal, S.CancelReason.parse(reason)); return this.workItemDetail(c, id); }
  /** Autopilot on/off (console Autonomous mode); autopilot_by = the caller. Event `work_item.autopilot_changed`. */
  async setAutopilot(c: Caller, id: string, enabled: boolean) {
    await this.d.workItems.setAutopilot(c.tenantId, id, enabled, principalRef(c.principal), { kind: c.principal.kind === 'human' ? 'human' : 'system', id: c.principal.id });
    return this.workItemDetail(c, id);
  }
  async startWorkItem(c: Caller, id: string) { const o = await this.d.lifecycle.submit(c.tenantId, id, c.principal); return { ...(await this.workItemDetail(c, id)), orchestration: o }; }
  /** Rework run (feedback → re-spec → re-plan → execution) for an in_progress (changes requested) / rolled_back item. */
  async reworkWorkItem(c: Caller, id: string, feedback: string) { const o = await this.d.lifecycle.rework(c.tenantId, id, c.principal, feedback); return { ...(await this.workItemDetail(c, id)), orchestration: o }; }

  // ------------------------------------------------------------------ clarification
  question(i: InboxItem) {
    const q = i.payload as QuestionPayload;
    const label = q.options?.find((o) => o.id === i.response?.optionId)?.label;
    return {
      questionId: i.itemId, workItemId: i.workItemId ?? null, taskId: i.taskId ?? null, text: q.question, options: q.options ?? [], recommendedOptionId: q.recommendedOptionId ?? null,
      recommendationRationale: q.recommendationRationale ?? null, context: q.context ?? null, blocking: q.blocking ?? true, status: i.status === 'open' ? ('open' as const) : i.status === 'expired' ? ('expired' as const) : i.status === 'cancelled' ? ('cancelled' as const) : ('answered' as const),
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
      taskId: t.taskId, workflowId: t.workflowId, workItemId: t.workItemId, nodeId: t.nodeId, nodeKind: t.nodeKind, role: t.role ?? null, title: t.title, description: t.description ?? null, outputContract: t.outputContract ?? null, sideEffectClass: t.sideEffectClass,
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
        impactBasis: p.impact.basis ?? null, affectedServices: p.impact.affectedServices ?? [], affectedWorkItems: p.impact.affectedWorkItems ?? [], affectedTests: p.impact.affectedTests ?? [],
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
  /** QA report of the integrated result (tasks, AC coverage, verifier, bug reports, QA sign-off) — what GQ evaluates. */
  async qaReport(c: Caller, workItemId: string) { await this.d.workItems.get(c.tenantId, workItemId); return this.d.evidence.qaReport(c.tenantId, workItemId); }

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
