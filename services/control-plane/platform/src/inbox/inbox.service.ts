/**
 * Human Inbox — docs/03 §15.1, docs/06 §3/§8. Questions (options + recommendation), approvals (package → package hash;
 * approver ≠ requester; SE4 needs two DISTINCT approvers; rationale recorded; decided approval → verifiable record),
 * escalations. SLA: past `slaDueAt` an open item escalates once per level; past `expiresAt` it expires.
 */
import type { RiskTier } from '../common/contracts.js';
import { AI_AUTHORED_ACTION, STAGE_GATE_ACTION, requesterMayApprove, selfApprovalMessage, type SelfApprovalPolicy } from './self-approval.js';
import { Approval } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import type { Principal, TxContext } from '../common/tx.js';
import { hashObject, newId, systemClock, type Clock } from '../common/util.js';
import { nullEventSink, type EventSink } from '../events/sink.js';
import type { InterventionLogger } from './interventions.js';
import { AUTOPILOT_REF_PREFIX, autopilotOnBehalfOf, isAutopilotPrincipal } from './autopilot-principal.js';
import {
  ApprovalPackage, EscalationPayload, QuestionPayload,
  type ApprovalDecision, type ApprovalRecord, type ApprovalRow, type InboxItem, type InboxKind, type InboxStatus, type InboxStore,
} from './types.js';

export interface ApproverAuthorizer { canApprove(approver: Principal, approval: ApprovalRow): boolean | Promise<boolean> }
/** Default: approvers need one of the roles approver / lead / admin; SE4 additionally excludes `viewer`-only principals. */
export const roleAuthorizer: ApproverAuthorizer = { canApprove: (p) => p.roles.some((r) => ['approver', 'lead', 'admin', 'platform-admin'].includes(r)) };

export interface InboxOptions { selfApproval?: SelfApprovalPolicy; clock?: Clock; events?: EventSink; interventions?: InterventionLogger; authorizer?: ApproverAuthorizer; onEscalate?: (item: InboxItem, ctx: TxContext) => Promise<void> | void; defaultSlaMinutes?: number; defaultExpiryMinutes?: number; reescalateAfterMinutes?: number }
interface Common { title?: string; requestedBy: string; assignee?: string; projectId?: string; workItemId?: string; taskId?: string; slaMinutes?: number; expiresInMinutes?: number }
export interface AnswerInput { by: Principal; optionId?: string; text?: string; reasonCode?: string; interventionType?: string }
export interface DecideInput { approver: Principal; decision: 'approved' | 'rejected'; rationale: string; packageHash: string }
export interface DecideResult { approval: ApprovalRow; item: InboxItem; final: boolean; record?: ApprovalRecord }

export function normalizePackage(pkg: ApprovalPackage): ApprovalPackage {
  return { ...pkg, impact: { ...pkg.impact, affectedComponents: [...new Set(pkg.impact.affectedComponents)].sort() }, evidenceIds: [...new Set(pkg.evidenceIds)].sort() };
}
export const packageHash = (pkg: ApprovalPackage) => hashObject(normalizePackage(pkg));
/** SE4 (or an explicit two-person package) needs two DISTINCT approvers. */
export const requiredApprovals = (se: ApprovalRow['sideEffectClass'], pkg?: Pick<ApprovalPackage, 'twoPersonRule'>) => (se === 'SE4' || pkg?.twoPersonRule ? 2 : 1);
const minutes = (a: string, b: string) => Math.max(0, (new Date(b).getTime() - new Date(a).getTime()) / 60_000);
export const principalRef = (p: Principal) => {
  const onBehalfOf = autopilotOnBehalfOf(p);
  return onBehalfOf !== undefined ? `${AUTOPILOT_REF_PREFIX}${onBehalfOf}` : `${p.kind === 'human' ? 'user' : p.kind}:${p.id}`;
};

export class InboxService {
  private readonly clock: Clock;
  private readonly events: EventSink;
  constructor(private readonly store: InboxStore, private readonly opts: InboxOptions = {}) {
    this.clock = opts.clock ?? systemClock;
    this.events = opts.events ?? nullEventSink;
  }

  private parse<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ path: (string | number)[]; message: string }> } } }, v: unknown, what: string): T {
    const r = schema.safeParse(v);
    if (!r.success) throw new PlatformError('BAD_INPUT', `invalid ${what}: ${r.error.issues.map((i) => `${i.path.join('.') || '-'}: ${i.message}`).join('; ')}`, 'INVALID_INPUT');
    return r.data;
  }
  private window(c: Common) {
    const now = this.clock.now();
    const sla = c.slaMinutes && c.slaMinutes > 0 ? c.slaMinutes : (this.opts.defaultSlaMinutes ?? 60);
    const exp = c.expiresInMinutes ?? Math.max(this.opts.defaultExpiryMinutes ?? 24 * 60, sla);
    if (!(sla > 0) || !(exp >= sla)) throw new PlatformError('BAD_INPUT', 'require 0 < slaMinutes ≤ expiresInMinutes', 'INVALID_INPUT');
    return { createdAt: now.toISOString(), slaDueAt: new Date(now.getTime() + sla * 60_000).toISOString(), expiresAt: new Date(now.getTime() + exp * 60_000).toISOString() };
  }
  private newItem(tenantId: string, kind: InboxKind, c: Common, payload: InboxItem['payload'], title: string, approvalId?: string): InboxItem {
    if (!c.requestedBy) throw new PlatformError('BAD_INPUT', 'requestedBy is required', 'INVALID_INPUT');
    return {
      itemId: newId('q'), tenantId, kind, status: 'open', title: c.title ?? title, requestedBy: c.requestedBy, payload, escalationLevel: 0, ...this.window(c),
      ...(c.projectId ? { projectId: c.projectId } : {}), ...(c.workItemId ? { workItemId: c.workItemId } : {}), ...(c.taskId ? { taskId: c.taskId } : {}),
      ...(c.assignee ? { assignee: c.assignee } : {}), ...(approvalId ? { approvalId } : {}),
    };
  }
  private async emit(ctx: TxContext, item: InboxItem, eventType: string, actor: string, payload: Record<string, unknown>, idempotencyKey?: string) {
    await this.events.emit({
      eventType, tenantId: item.tenantId, actor, payload: { itemId: item.itemId, kind: item.kind, ...payload },
      ...(item.projectId ? { projectId: item.projectId } : {}), ...(item.workItemId ? { workItemId: item.workItemId } : {}), ...(item.taskId ? { taskId: item.taskId } : {}), ...(idempotencyKey ? { idempotencyKey } : {}),
    }, ctx);
  }
  private async mustItem(ctx: TxContext, itemId: string) {
    const i = await this.store.getItem(ctx, itemId);
    if (!i) throw new PlatformError('NOT_FOUND', `inbox item ${itemId} not found`, 'NOT_FOUND');
    return i;
  }
  /**
   * Humans only — with ONE documented exception: the autopilot principal minted by inbox/autopilot-principal.ts (a human
   * enabled Autonomous mode on the work item; API callers can never present it). SE4 stays human: see decideApproval.
   */
  private requireHuman(p: Principal) { if (isAutopilotPrincipal(p)) return; if (p.kind !== 'human') throw new PlatformError('PERMISSION_DENIED', `inbox items are answered by humans only (got ${p.kind}:${p.id})`, 'NOT_HUMAN'); }
  private async save(ctx: TxContext, next: InboxItem, prev: InboxItem) {
    if (!(await this.store.updateItem(ctx, next, { status: prev.status, escalationLevel: prev.escalationLevel }))) throw new PlatformError('BUSY', `inbox item ${prev.itemId} changed concurrently`, 'CONCURRENT_MODIFICATION');
  }
  /** Late answers are refused even before the sweeper has persisted the expiry. */
  private assertOpen(item: InboxItem) {
    if (item.status !== 'open') throw new PlatformError('BAD_INPUT', `inbox item ${item.itemId} is ${item.status}`, 'INVALID_STATE');
    if (this.clock.now().getTime() >= new Date(item.expiresAt).getTime()) throw new PlatformError('BAD_INPUT', `inbox item ${item.itemId} expired at ${item.expiresAt}`, 'EXPIRED');
  }

  // ------------------------------------------------------------------ questions
  askQuestion(tenantId: string, input: Common & { question: unknown }, outer?: TxContext): Promise<InboxItem> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const q = this.parse(QuestionPayload, input.question, 'question');
      const item = this.newItem(tenantId, 'question', input, q, q.question);
      await this.store.insertItem(ctx, item);
      await this.emit(ctx, item, 'inbox.item_created', input.requestedBy, { question: q.question, recommendedOptionId: q.recommendedOptionId, slaDueAt: item.slaDueAt }, `inbox.item_created:${item.itemId}`);
      return item;
    }, outer);
  }

  answerQuestion(tenantId: string, itemId: string, input: AnswerInput, outer?: TxContext): Promise<InboxItem> {
    return this.store.runInTx(tenantId, async (ctx) => {
      this.requireHuman(input.by);
      const item = await this.mustItem(ctx, itemId);
      if (item.kind === 'approval') throw new PlatformError('BAD_INPUT', 'approvals are decided with decideApproval', 'INVALID_STATE');
      this.assertOpen(item);
      const options = item.kind === 'question' ? (item.payload as QuestionPayload).options : (item.payload as EscalationPayload).options;
      const allowFree = item.kind === 'question' ? (item.payload as QuestionPayload).allowFreeText : true;
      if (input.optionId !== undefined && !options.some((o) => o.id === input.optionId)) throw new PlatformError('BAD_INPUT', `unknown option ${input.optionId}`, 'INVALID_INPUT');
      if (input.optionId === undefined) {
        if (!input.text?.trim()) throw new PlatformError('BAD_INPUT', 'answer requires an option or text', 'INVALID_INPUT');
        if (!allowFree) throw new PlatformError('BAD_INPUT', 'this question requires choosing one of the options', 'INVALID_INPUT');
      }
      const at = this.clock.now().toISOString();
      const next: InboxItem = { ...item, status: 'answered', response: { by: principalRef(input.by), at, ...(input.optionId ? { optionId: input.optionId } : {}), ...(input.text ? { text: input.text } : {}) }, resolvedAt: at };
      await this.save(ctx, next, item);
      const followed = item.kind === 'question' ? input.optionId === (item.payload as QuestionPayload).recommendedOptionId : null;
      await this.emit(ctx, next, item.kind === 'question' ? 'inbox.question_answered' : 'inbox.escalation_resolved', principalRef(input.by), { optionId: input.optionId ?? null, followedRecommendation: followed });
      if (this.opts.interventions && (item.taskId || item.workItemId) && !isAutopilotPrincipal(input.by)) {
        await this.opts.interventions.record(tenantId, {
          type: input.interventionType ?? (item.kind === 'question' ? 'clarification' : 'steering'), reasonCode: input.reasonCode ?? (item.kind === 'question' ? 'SPEC_GAP' : 'OTHER'),
          actor: principalRef(input.by), ...(item.taskId ? { taskId: item.taskId } : {}), ...(item.workItemId ? { workItemId: item.workItemId } : {}),
          ...(item.kind === 'escalation' && (item.payload as EscalationPayload).attributionId ? { linkedAttribution: (item.payload as EscalationPayload).attributionId! } : {}),
          durationMin: minutes(item.createdAt, at), payloadRef: `inbox:${item.itemId}`,
        }, ctx);
      }
      return next;
    }, outer);
  }

  escalate(tenantId: string, input: Common & { escalation: unknown }, outer?: TxContext): Promise<InboxItem> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const e = this.parse(EscalationPayload, input.escalation, 'escalation');
      if (e.recommendedOptionId && !e.options.some((o) => o.id === e.recommendedOptionId)) throw new PlatformError('BAD_INPUT', 'recommendedOptionId must be one of the options', 'INVALID_INPUT');
      const item = this.newItem(tenantId, 'escalation', input, e, `Escalation: ${e.reason}`.slice(0, 300));
      await this.store.insertItem(ctx, item);
      await this.emit(ctx, item, 'inbox.item_created', input.requestedBy, { source: e.source, reason: e.reason, attributionId: e.attributionId ?? null }, `inbox.item_created:${item.itemId}`);
      return item;
    }, outer);
  }

  cancel(tenantId: string, itemId: string, by: string, reason: string, outer?: TxContext): Promise<InboxItem> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const item = await this.mustItem(ctx, itemId);
      if (item.status !== 'open') throw new PlatformError('BAD_INPUT', `inbox item ${itemId} is ${item.status}`, 'INVALID_STATE');
      if (!reason.trim()) throw new PlatformError('BAD_INPUT', 'cancellation reason required', 'INVALID_INPUT');
      const at = this.clock.now().toISOString();
      const next: InboxItem = { ...item, status: 'cancelled', resolvedAt: at, response: { by, text: reason, at } };
      await this.save(ctx, next, item);
      if (item.approvalId) {
        const a = await this.store.getApproval(ctx, item.approvalId);
        if (a && !a.decision) await this.store.updateApproval(ctx, { ...a, decision: 'expired', decidedAt: at, rationale: `cancelled: ${reason}` }, a.approver);
      }
      await this.emit(ctx, next, 'inbox.item_cancelled', by, { reason });
      return next;
    }, outer);
  }

  // ------------------------------------------------------------------ approvals
  requestApproval(tenantId: string, input: Common & { package: unknown }, outer?: TxContext): Promise<{ item: InboxItem; approval: ApprovalRow }> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const pkg = normalizePackage(this.parse(ApprovalPackage, input.package, 'approval package'));
      const hash = packageHash(pkg);
      const approvalId = newId('ap');
      const item = this.newItem(tenantId, 'approval', input, pkg, `Approve: ${pkg.action}`.slice(0, 300), approvalId);
      const approval: ApprovalRow = {
        ...this.parse(Approval, { approvalId, tenantId, taskId: input.taskId, workItemId: input.workItemId, action: pkg.action, sideEffectClass: pkg.sideEffectClass, packageHash: hash, requestedBy: input.requestedBy, requestedAt: item.createdAt, expiresAt: item.expiresAt }, 'approval'),
        package: pkg,
      };
      await this.store.insertApproval(ctx, approval);
      await this.store.insertItem(ctx, item);
      await this.emit(ctx, item, 'approval.requested', input.requestedBy, { approvalId, action: pkg.action, sideEffectClass: pkg.sideEffectClass, packageHash: hash, requiredApprovals: requiredApprovals(pkg.sideEffectClass, pkg), expiresAt: item.expiresAt }, `approval.requested:${approvalId}`);
      return { item, approval };
    }, outer);
  }

  /**
   * One approver's decision. Human, authorised, ≠ requester, ≠ an earlier approver, rationale, exact package hash, pending & unexpired.
   * A rejection is final; approval needs 1 decision (SE0–SE3) or 2 DISTINCT ones (SE4).
   */
  decideApproval(tenantId: string, approvalId: string, input: DecideInput, outer?: TxContext): Promise<DecideResult> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const a = await this.store.getApproval(ctx, approvalId);
      if (!a) throw new PlatformError('NOT_FOUND', `approval ${approvalId} not found`, 'NOT_FOUND');
      const item = await this.store.getItemByApproval(ctx, approvalId);
      if (!item) throw new PlatformError('INTERNAL', `inbox item for approval ${approvalId} missing`);
      if (a.decision) throw new PlatformError('BAD_INPUT', `approval ${approvalId} already ${a.decision}`, 'INVALID_STATE');
      this.assertOpen(item);
      this.requireHuman(input.approver);
      // two DISTINCT humans for SE4 / two-person packages: autopilot never takes part (not even as one of the two)
      if (isAutopilotPrincipal(input.approver) && requiredApprovals(a.sideEffectClass, a.package) > 1) throw new PlatformError('PERMISSION_DENIED', `${a.action} needs two distinct human approvers; autopilot cannot decide it`, 'NOT_HUMAN');
      // SDLC stage gates are decided by the requester, never by the autopilot (Supervised and Autonomous alike)
      if (isAutopilotPrincipal(input.approver) && STAGE_GATE_ACTION.test(a.action)) throw new PlatformError('PERMISSION_DENIED', `${a.action.split(':')[0]} is an SDLC stage gate: the requester decides it, not the autopilot`, 'NOT_HUMAN');
      const who = principalRef(input.approver);
      const tier = (a.package as { risk?: { tier?: RiskTier } } | undefined)?.risk?.tier;
      if ((who === a.requestedBy || input.approver.id === a.requestedBy) && !requesterMayApprove(a.action, tier, this.opts.selfApproval)) {
        throw new PlatformError('PERMISSION_DENIED', selfApprovalMessage(a.action, tier, this.opts.selfApproval), 'SELF_APPROVAL');
      }
      // segregation of duties also binds autopilot: deciding ON BEHALF of the submitter is the submitter deciding
      // (`autopilot:user:ann` ≠ `user:ann` textually, which let T3+ AI-drafted specs / plans through unreviewed)
      const onBehalfOf = autopilotOnBehalfOf(input.approver);
      if (onBehalfOf !== undefined && onBehalfOf === a.requestedBy && AI_AUTHORED_ACTION.test(a.action) && !requesterMayApprove(a.action, tier, this.opts.selfApproval)) {
        throw new PlatformError('PERMISSION_DENIED', `${selfApprovalMessage(a.action, tier, this.opts.selfApproval)} (autopilot acts on behalf of the submitter)`, 'SELF_APPROVAL');
      }
      if (a.approver === who) throw new PlatformError('PERMISSION_DENIED', `${who} already approved; SE4 requires a second, different approver`, 'DUPLICATE_APPROVER');
      const authorizer = this.opts.authorizer ?? roleAuthorizer;
      // the requester approves their own work item's stages without an approver role (the stage gate is their review)
      const requesterGate = (who === a.requestedBy || input.approver.id === a.requestedBy) && STAGE_GATE_ACTION.test(a.action);
      if (!requesterGate && !(await authorizer.canApprove(input.approver, a))) throw new PlatformError('PERMISSION_DENIED', `${who} is not authorised to approve ${a.action}`, 'NOT_AUTHORIZED');
      if (!input.rationale?.trim()) throw new PlatformError('BAD_INPUT', 'a decision rationale is required', 'RATIONALE_REQUIRED');
      if (input.packageHash !== a.packageHash) throw new PlatformError('BAD_INPUT', 'the decision refers to a different approval package (hash mismatch)', 'PACKAGE_MISMATCH');
      const at = this.clock.now().toISOString();
      await this.store.insertDecision(ctx, { approvalId, tenantId, approver: who, decision: input.decision, rationale: input.rationale, packageHash: a.packageHash, decidedAt: at });
      const approvalsSoFar = (await this.store.listDecisions(ctx, approvalId)).filter((d) => d.decision === 'approved');
      const final = input.decision === 'rejected' || approvalsSoFar.length >= requiredApprovals(a.sideEffectClass, a.package);
      const next: ApprovalRow = { ...a };
      if (!a.approver) next.approver = who; else next.secondApprover = who;
      let record: ApprovalRecord | undefined;
      if (final) {
        next.decision = input.decision; next.decidedAt = at; next.rationale = input.rationale;
        record = this.buildRecord(next, await this.store.listDecisions(ctx, approvalId));
        next.recordHash = record.recordHash;
      }
      if (!(await this.store.updateApproval(ctx, next, a.approver))) throw new PlatformError('BUSY', `approval ${approvalId} changed concurrently`, 'CONCURRENT_MODIFICATION');
      let nextItem = item;
      if (final) {
        nextItem = { ...item, status: 'decided', response: { by: who, decision: input.decision, text: input.rationale, at }, resolvedAt: at };
        await this.save(ctx, nextItem, item);
        await this.emit(ctx, nextItem, 'approval.decided', who, { approvalId, decision: input.decision, packageHash: a.packageHash, sideEffectClass: a.sideEffectClass, action: a.action, approvers: record!.decisions.map((d) => d.approver), recordHash: record!.recordHash }, `approval.decided:${approvalId}`);
      } else {
        await this.emit(ctx, item, 'approval.partially_approved', who, { approvalId, approvals: approvalsSoFar.length, required: requiredApprovals(a.sideEffectClass, a.package) });
      }
      // the intervention log measures HUMAN interventions (KPIs): autopilot decisions are audited by autopilot.* events instead
      if (this.opts.interventions && (a.taskId || a.workItemId) && !isAutopilotPrincipal(input.approver)) {
        await this.opts.interventions.record(tenantId, {
          type: input.decision === 'approved' ? 'approval' : 'rejection', reasonCode: 'POLICY_REQUIRED', actor: who, ...(a.taskId ? { taskId: a.taskId } : {}), ...(a.workItemId ? { workItemId: a.workItemId } : {}),
          durationMin: minutes(a.requestedAt, at), payloadRef: `approval:${approvalId}#${a.packageHash}`,
        }, ctx);
      }
      return { approval: next, item: nextItem, final, ...(record ? { record } : {}) };
    }, outer);
  }

  private buildRecord(a: ApprovalRow, decisions: ApprovalDecision[]): ApprovalRecord {
    const body: Omit<ApprovalRecord, 'recordHash'> = {
      evidenceRef: `approval:${a.approvalId}`, approvalId: a.approvalId, tenantId: a.tenantId, action: a.action, sideEffectClass: a.sideEffectClass, packageHash: a.packageHash,
      decision: a.decision!, requestedBy: a.requestedBy, requestedAt: a.requestedAt, decidedAt: a.decidedAt!,
      decisions: decisions.map((d) => ({ approver: d.approver, decision: d.decision, rationale: d.rationale, decidedAt: d.decidedAt })),
      ...(a.taskId ? { taskId: a.taskId } : {}), ...(a.workItemId ? { workItemId: a.workItemId } : {}),
    };
    return { ...body, recordHash: hashObject(body) };
  }

  getApprovalRecord(tenantId: string, approvalId: string): Promise<ApprovalRecord> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const a = await this.store.getApproval(ctx, approvalId);
      if (!a) throw new PlatformError('NOT_FOUND', `approval ${approvalId} not found`);
      if (!a.decision || !a.decidedAt) throw new PlatformError('BAD_INPUT', `approval ${approvalId} is not decided yet`, 'INVALID_STATE');
      const rec = this.buildRecord(a, await this.store.listDecisions(ctx, approvalId));
      if (a.recordHash && a.recordHash !== rec.recordHash) throw new PlatformError('INTERNAL', `approval ${approvalId} record hash mismatch (tampered?)`);
      return rec;
    });
  }
  /** True only for an approved approval whose package hash matches what is about to be executed. */
  async isApprovedFor(tenantId: string, approvalId: string, pkgHash: string): Promise<boolean> {
    const a = await this.store.runInTx(tenantId, (ctx) => this.store.getApproval(ctx, approvalId));
    return !!a && a.decision === 'approved' && a.packageHash === pkgHash;
  }
  getApproval(tenantId: string, approvalId: string, outer?: TxContext) { return this.store.runInTx(tenantId, (ctx) => this.store.getApproval(ctx, approvalId), outer); }
  getItem(tenantId: string, itemId: string, outer?: TxContext) { return this.store.runInTx(tenantId, (ctx) => this.mustItem(ctx, itemId), outer); }
  listDecisions(tenantId: string, approvalId: string) { return this.store.runInTx(tenantId, (ctx) => this.store.listDecisions(ctx, approvalId)); }
  list(tenantId: string, filter: { status?: InboxStatus; kind?: InboxKind; assignee?: string; taskId?: string; workItemId?: string } = {}) { return this.store.runInTx(tenantId, (ctx) => this.store.listItems(ctx, filter)); }

  // ------------------------------------------------------------------ SLA
  private async expire(ctx: TxContext, item: InboxItem) {
    const at = this.clock.now().toISOString();
    const next: InboxItem = { ...item, status: 'expired', resolvedAt: at };
    if (!(await this.store.updateItem(ctx, next, { status: 'open', escalationLevel: item.escalationLevel }))) return null;
    if (item.approvalId) {
      const a = await this.store.getApproval(ctx, item.approvalId);
      if (a && !a.decision) {
        // an SE4 approval with a single approver never becomes approved: it just expires
        await this.store.updateApproval(ctx, { ...a, decision: 'expired', decidedAt: at }, a.approver);
        await this.emit(ctx, next, 'approval.expired', 'system:inbox-sla', { approvalId: a.approvalId, action: a.action, sideEffectClass: a.sideEffectClass }, `approval.expired:${a.approvalId}`);
      }
    }
    await this.emit(ctx, next, 'inbox.item_expired', 'system:inbox-sla', { expiresAt: item.expiresAt }, `inbox.item_expired:${item.itemId}`);
    return next;
  }

  sweep(tenantId: string, outer?: TxContext): Promise<{ escalated: InboxItem[]; expired: InboxItem[] }> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const now = this.clock.now();
      const escalated: InboxItem[] = []; const expired: InboxItem[] = [];
      for (const item of await this.store.listItems(ctx, { status: 'open' })) {
        if (now.getTime() >= new Date(item.expiresAt).getTime()) { const e = await this.expire(ctx, item); if (e) expired.push(e); continue; }
        if (now.getTime() >= new Date(item.slaDueAt).getTime()) {
          const windowMs = this.opts.reescalateAfterMinutes !== undefined ? this.opts.reescalateAfterMinutes * 60_000 : new Date(item.slaDueAt).getTime() - new Date(item.escalatedAt ?? item.createdAt).getTime();
          const nextDue = new Date(Math.min(now.getTime() + Math.max(windowMs, 60_000), new Date(item.expiresAt).getTime())).toISOString();
          const next: InboxItem = { ...item, escalatedAt: now.toISOString(), escalationLevel: item.escalationLevel + 1, slaDueAt: nextDue };
          if (!(await this.store.updateItem(ctx, next, { status: 'open', escalationLevel: item.escalationLevel }))) continue;
          await this.emit(ctx, next, 'inbox.sla_breached', 'system:inbox-sla', { level: next.escalationLevel, slaDueAt: item.slaDueAt, nextSlaDueAt: nextDue }, `inbox.sla_breached:${item.itemId}:${next.escalationLevel}`);
          await this.opts.onEscalate?.(next, ctx);
          escalated.push(next);
        }
      }
      return { escalated, expired };
    }, outer);
  }
}
