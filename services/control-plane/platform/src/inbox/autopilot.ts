/**
 * Autopilot decider — console Workspace "Autonomous" mode: the whole SDLC flow of a work item runs without a human.
 *
 * The Go orchestrator blocks on Inbox items (clarification questions → `answer`; `spec:` / `plan:` approvals →
 * `spec_approved` / `plan_approved`; release approvals & escalations → `approval_decided`). For work items with
 * `autopilot = true` (migration 0030) this decider, run from the inbox sweep (workers.ts), decides those items itself
 * once they are older than a grace period (MSN_AUTOPILOT_GRACE_SEC — an assistant in the chat may answer first with
 * real context). Every decision goes through LifecycleService.decide, i.e. the SAME path as a human decision, so the
 * lifecycle sends the same orchestrator signals; nothing about the orchestrator changes.
 *
 *  - question   → the recommended option, else the first option, else free text; always marked as an assumption
 *                 ("[autopilot assumption] …") so a human can confirm it later.
 *  - approval   → approved when ONE approval suffices (spec:/plan:/release/… below SE4 without twoPersonRule).
 *                 SE4 / two-person approvals stay human (two DISTINCT humans): `autopilot.skipped` is recorded once.
 *  - escalation → recommendedOptionId, else retry, else replan, else the first option — at most
 *                 MSN_AUTOPILOT_MAX_RETRIES times per work item; after that `cancel` when offered (`autopilot.gave_up`),
 *                 so nothing loops forever. Without a `cancel` option the item is left to a human.
 *
 * The acting principal is minted by inbox/autopilot-principal.ts (the one narrow exception to "inbox items are answered
 * by humans only"); decisions are attributed to `autopilot:<autopilot_by>` (the human who enabled autopilot) with the
 * rationale "Autopilot (Autonomous mode, enabled by <autopilot_by>): <why>". Each decision emits `autopilot.decided`.
 */
import type { Principal } from '../common/tx.js';
import { systemClock, type Clock } from '../common/util.js';
import { nullEventSink, type EventSink } from '../events/sink.js';
import type { WorkItemRecord } from '../work/types.js';
import { AUTOPILOT_REF_PREFIX, mintAutopilotPrincipal } from './autopilot-principal.js';
import { requiredApprovals, type InboxService } from './inbox.service.js';
import type { ApprovalPackage, EscalationPayload, InboxItem, QuestionPayload } from './types.js';

export type DecideBody = { decision: 'approve' | 'reject' | 'answer' | 'resolve'; optionId?: string; answer?: string; rationale?: string; reasonCode?: string; packageHash?: string };

export interface AutopilotDeps {
  inbox: Pick<InboxService, 'list' | 'getApproval'>;
  workItems: { get(tenantId: string, workItemId: string): Promise<WorkItemRecord> };
  /** LifecycleService.decide — the human decision path (signals the orchestrator). */
  lifecycle: { decide(tenantId: string, itemId: string, by: Principal, body: DecideBody): Promise<unknown> };
  /** Resolves the work item of a task-only item (WorkflowService.getTask). */
  workItemOfTask?: (tenantId: string, taskId: string) => Promise<string | undefined>;
  events?: EventSink;
  clock?: Clock;
  graceSec: number;
  maxRetries: number;
  logger?: { info?(msg: string, data?: Record<string, unknown>): void; warn(msg: string, data?: Record<string, unknown>): void };
}

export interface AutopilotOutcome { itemId: string; workItemId: string; kind: InboxItem['kind']; outcome: 'decided' | 'skipped' | 'gave_up' | 'failed'; decision?: string; reason?: string }

const TERMINAL = new Set(['done', 'rolled_back', 'rejected', 'cancelled']);
export const AUTOPILOT_ASSUMPTION = '[autopilot assumption]';
export const AUTOPILOT_DEFAULT_ANSWER = 'Assumed by autopilot: proceed with project defaults; to be confirmed';

type Plan =
  | { kind: 'decide'; body: DecideBody; decision: string; why: string; gaveUp?: boolean }
  | { kind: 'skip'; reason: string; gaveUp?: boolean };

export class AutopilotDecider {
  private readonly clock: Clock;
  private readonly events: EventSink;
  /** (tenant, item, event) already recorded — the idempotency key dedupes across restarts / replicas as well. */
  private readonly noted = new Set<string>();

  constructor(private readonly d: AutopilotDeps) {
    this.clock = d.clock ?? systemClock;
    this.events = d.events ?? nullEventSink;
  }

  /** Decides every eligible open Inbox item of the tenant's autopilot work items. One failing item never stops the rest. */
  async sweep(tenantId: string): Promise<AutopilotOutcome[]> {
    const now = this.clock.now().getTime();
    const graceMs = Math.max(0, this.d.graceSec) * 1000;
    const open = (await this.d.inbox.list(tenantId, { status: 'open' })).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const workItems = new Map<string, WorkItemRecord | null>();
    const out: AutopilotOutcome[] = [];
    for (const item of open) {
      if (now - new Date(item.createdAt).getTime() < graceMs) continue;
      if (now >= new Date(item.expiresAt).getTime()) continue; // the SLA sweep expires it
      const workItemId = item.workItemId ?? (item.taskId && this.d.workItemOfTask ? await this.d.workItemOfTask(tenantId, item.taskId).catch(() => undefined) : undefined);
      if (!workItemId) continue;
      if (!workItems.has(workItemId)) workItems.set(workItemId, await this.d.workItems.get(tenantId, workItemId).catch(() => null));
      const wi = workItems.get(workItemId);
      if (!wi?.autopilot || !wi.autopilotBy || TERMINAL.has(wi.status)) continue;
      try {
        out.push(await this.handle(tenantId, item, wi));
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        // typically a human (or the chat assistant) decided the item concurrently: nothing to do
        this.d.logger?.warn('autopilot decision failed', { tenantId, itemId: item.itemId, workItemId, kind: item.kind, error: reason });
        out.push({ itemId: item.itemId, workItemId, kind: item.kind, outcome: 'failed', reason });
      }
    }
    return out;
  }

  private async handle(tenantId: string, item: InboxItem, wi: WorkItemRecord): Promise<AutopilotOutcome> {
    const by = wi.autopilotBy!;
    const plan = await this.plan(tenantId, item, wi);
    const base = { itemId: item.itemId, workItemId: wi.workItemId, kind: item.kind };
    if (plan.kind === 'skip') {
      const type = plan.gaveUp ? 'autopilot.gave_up' : 'autopilot.skipped';
      await this.noteOnce(tenantId, item, wi, type, { reason: plan.reason });
      return { ...base, outcome: plan.gaveUp ? 'gave_up' : 'skipped', reason: plan.reason };
    }
    const rationale = `Autopilot (Autonomous mode, enabled by ${by}): ${plan.why}`;
    await this.d.lifecycle.decide(tenantId, item.itemId, mintAutopilotPrincipal(by), { ...plan.body, rationale });
    await this.emit(tenantId, item, wi, 'autopilot.decided', { decision: plan.decision, rationale, enabledBy: by }, `autopilot.decided:${item.itemId}`);
    if (plan.gaveUp) await this.noteOnce(tenantId, item, wi, 'autopilot.gave_up', { reason: plan.why, decision: plan.decision });
    this.d.logger?.info?.('autopilot decided inbox item', { tenantId, itemId: item.itemId, workItemId: wi.workItemId, kind: item.kind, decision: plan.decision });
    return { ...base, outcome: plan.gaveUp ? 'gave_up' : 'decided', decision: plan.decision };
  }

  private async plan(tenantId: string, item: InboxItem, wi: WorkItemRecord): Promise<Plan> {
    if (item.kind === 'question') {
      const q = item.payload as QuestionPayload;
      const opt = q.options.find((o) => o.id === q.recommendedOptionId) ?? q.options[0];
      if (opt) {
        const rec = opt.id === q.recommendedOptionId;
        return { kind: 'decide', decision: opt.id, why: `${rec ? 'recommended' : 'first'} option "${opt.label}" assumed`,
          body: { decision: 'answer', optionId: opt.id, answer: `${AUTOPILOT_ASSUMPTION} ${opt.label}${opt.description ? ` — ${opt.description}` : ''}` } };
      }
      if (q.allowFreeText) return { kind: 'decide', decision: 'free_text', why: 'no options: project defaults assumed', body: { decision: 'answer', answer: `${AUTOPILOT_ASSUMPTION} ${AUTOPILOT_DEFAULT_ANSWER}` } };
      return { kind: 'skip', reason: 'question has no options and no free text allowed' };
    }

    if (item.kind === 'approval') {
      const a = item.approvalId ? await this.d.inbox.getApproval(tenantId, item.approvalId) : null;
      if (!a) return { kind: 'skip', reason: 'approval record missing' };
      if (requiredApprovals(a.sideEffectClass, a.package as ApprovalPackage) > 1) {
        return { kind: 'skip', reason: `${a.action} (${a.sideEffectClass}${(a.package as ApprovalPackage).twoPersonRule ? ', two-person rule' : ''}) needs two distinct human approvers` };
      }
      return { kind: 'decide', decision: 'approve', why: `${a.action} (${a.sideEffectClass}) approved — single-approver action`, body: { decision: 'approve', packageHash: a.packageHash } };
    }

    // escalation
    const e = item.payload as EscalationPayload;
    const ids = e.options.map((o) => o.id);
    const used = await this.escalationDecisions(tenantId, wi.workItemId);
    if (used >= Math.max(0, this.d.maxRetries)) {
      const why = `gave up after ${used} autopilot escalation decision(s) (max ${this.d.maxRetries})`;
      if (ids.includes('cancel')) return { kind: 'decide', decision: 'cancel', why: `${why}: cancelling`, gaveUp: true, body: { decision: 'resolve', optionId: 'cancel', answer: `[autopilot] cancel — ${why}` } };
      if (!ids.length) return { kind: 'decide', decision: 'cancel', why: `${why}: cancelling`, gaveUp: true, body: { decision: 'resolve', answer: 'cancel' } };
      return { kind: 'skip', gaveUp: true, reason: `${why}; no cancel option — left to a human` };
    }
    const pick = (e.recommendedOptionId && ids.includes(e.recommendedOptionId) ? e.recommendedOptionId : undefined)
      ?? ['retry', 'replan'].find((x) => ids.includes(x)) ?? ids[0];
    const attempt = `autopilot escalation decision ${used + 1}/${this.d.maxRetries}`;
    if (!pick) return { kind: 'decide', decision: 'retry', why: `no options: retry (${attempt})`, body: { decision: 'resolve', answer: 'retry' } };
    const why = `${pick === e.recommendedOptionId ? 'recommended option' : 'option'} "${pick}" chosen (${attempt}; escalation: ${e.reason.slice(0, 200)})`;
    return { kind: 'decide', decision: pick, why, body: { decision: 'resolve', optionId: pick, answer: `[autopilot] ${pick}` } };
  }

  /** Autopilot escalation decisions so far for the work item (cancel decisions excluded) — derived from the Inbox itself. */
  private async escalationDecisions(tenantId: string, workItemId: string): Promise<number> {
    const items = await this.d.inbox.list(tenantId, { workItemId, kind: 'escalation' });
    return items.filter((i) => i.status === 'answered' && i.response?.by.startsWith(AUTOPILOT_REF_PREFIX) && (i.response.optionId ?? i.response.text) !== 'cancel').length;
  }

  private async noteOnce(tenantId: string, item: InboxItem, wi: WorkItemRecord, type: string, payload: Record<string, unknown>) {
    const key = `${type}:${item.itemId}`;
    if (this.noted.has(`${tenantId}:${key}`)) return;
    await this.emit(tenantId, item, wi, type, payload, key);
    this.noted.add(`${tenantId}:${key}`);
    if (this.noted.size > 10_000) this.noted.clear();
    this.d.logger?.info?.(`${type}`, { tenantId, itemId: item.itemId, workItemId: wi.workItemId, ...payload });
  }

  private emit(tenantId: string, item: InboxItem, wi: WorkItemRecord, eventType: string, payload: Record<string, unknown>, idempotencyKey: string) {
    return this.events.emit({
      eventType, tenantId, actor: `${AUTOPILOT_REF_PREFIX}${wi.autopilotBy}`, projectId: wi.projectId, workItemId: wi.workItemId, ...(item.taskId ? { taskId: item.taskId } : {}),
      payload: { itemId: item.itemId, kind: item.kind, workItemId: wi.workItemId, ...(item.approvalId ? { approvalId: item.approvalId } : {}), ...payload }, idempotencyKey,
    });
  }
}
