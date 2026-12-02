/**
 * Autopilot decider — console Workspace "Autonomous" mode: the whole SDLC flow of a work item runs without a human.
 *
 * The Go orchestrator blocks on Inbox items (clarification questions → `answer`; `spec:` / `plan:` approvals →
 * `spec_approved` / `plan_approved`; release approvals & escalations → `approval_decided`). For work items with
 * `autopilot = true` (migration 0030) this decider, run from the inbox sweep (workers.ts), decides those items itself
 * once they are older than a grace period (MSN_AUTOPILOT_GRACE_SEC — an assistant in the chat may answer first with
 * real context). SE0–SE1 approvals (in-sandbox tool calls the agent waits on inline) use the short
 * MSN_AUTOPILOT_SANDBOX_GRACE_SEC and a fast loop (`sweep(t, { sandboxOnly: true })`, MSN_AUTOPILOT_FAST_INTERVAL_MS).
 * Every decision goes through LifecycleService.decide, i.e. the SAME path as a human decision.
 *
 *  - question   → the recommended option, else the first option, else free text; always marked as an assumption
 *                 ("[autopilot assumption] …") so a human can confirm it later. Task-scoped questions (graph
 *                 interrupts after a harness escalation) are answered at most MSN_AUTOPILOT_MAX_RETRIES times per task
 *                 and question fingerprint — after that they are left to a human (`autopilot.gave_up`), no loop.
 *  - approval   → approved when ONE approval suffices (spec:/plan:/release/… below SE4 without twoPersonRule) and
 *                 segregation of duties allows it (T3+ specs / plans of the submitter stay human);
 *                 `budget.extend` at most MSN_AUTOPILOT_MAX_BUDGET_EXTENSIONS times per task.
 *                 SE4 / two-person approvals stay human (two DISTINCT humans): `autopilot.skipped` is recorded once.
 *  - escalation → harness escalations (origin `harness`: informational, the orchestrator asks its own question) are
 *                 resolved `retry` without spending any budget and never cancelled. Approval-timeout escalations of an
 *                 item that was already decided re-deliver the lost decision (LifecycleService.resignal). Otherwise
 *                 recommendedOptionId, else retry, else replan, else the first option — at most
 *                 MSN_AUTOPILOT_MAX_RETRIES times per task (or work item) AND reason fingerprint; after that `cancel`
 *                 when offered (`autopilot.gave_up`). Without a `cancel` option the item is left to a human.
 *
 * The acting principal is minted by inbox/autopilot-principal.ts (the one narrow exception to "inbox items are answered
 * by humans only"); decisions are attributed to `autopilot:<autopilot_by>` (the human who enabled autopilot) with the
 * rationale "Autopilot (Autonomous mode, enabled by <autopilot_by>): <why>". Each decision emits `autopilot.decided`.
 *
 * Requester mode ("Human as Requester", project-runs/autonomy.ts): work items of a project (or project run) in
 * `requester` autonomy mode are swept too, whether or not autopilot is on. Each item is classified by decision class:
 * routine / reversible technical items are decided as above (attributed to `autopilot:<requester>`, rationale
 * "Autonomy policy (requester mode, <rule>)"), business-critical ones (requirements not covered by the confirmed PRD,
 * financial, production release, irreversible data, security-risk acceptance, external commitments; T3+ caps) are left
 * to the requester. Both outcomes are appended to the autonomy decision log (work.autonomy_decisions).
 */
import { createHash } from 'node:crypto';
import type { Principal } from '../common/tx.js';
import type { RiskTier } from '../common/contracts.js';
import { systemClock, type Clock } from '../common/util.js';
import { nullEventSink, type EventSink } from '../events/sink.js';
import type { WorkItemRecord } from '../work/types.js';
import { AUTOPILOT_REF_PREFIX, mintAutopilotPrincipal } from './autopilot-principal.js';
import { requiredApprovals, type InboxService } from './inbox.service.js';
import { AI_AUTHORED_ACTION, STAGE_GATE_ACTION, requesterMayApprove, type SelfApprovalPolicy } from './self-approval.js';
import type { ApprovalPackage, EscalationPayload, InboxItem, QuestionPayload } from './types.js';
import { classifyEscalation, decideApproval, decideQuestion, type AutonomyContext, type Classification, type DecisionOutcome } from '../project-runs/autonomy.js';
import type { AutonomyPort } from '../project-runs/autonomy.service.js';

export type DecideBody = { decision: 'approve' | 'reject' | 'answer' | 'resolve'; optionId?: string; answer?: string; rationale?: string; reasonCode?: string; packageHash?: string };

export interface AutopilotDeps {
  inbox: Pick<InboxService, 'list' | 'getApproval'> & Partial<Pick<InboxService, 'getItem' | 'cancel'>>;
  workItems: { get(tenantId: string, workItemId: string): Promise<WorkItemRecord> };
  /** LifecycleService.decide — the human decision path (signals the orchestrator); resignal re-delivers a lost decision. */
  lifecycle: { decide(tenantId: string, itemId: string, by: Principal, body: DecideBody): Promise<unknown>; resignal?(tenantId: string, itemId: string, actor?: string): Promise<boolean> };
  /** Resolves the work item of a task-only item (WorkflowService.getTask). */
  workItemOfTask?: (tenantId: string, taskId: string) => Promise<string | undefined>;
  events?: EventSink;
  clock?: Clock;
  graceSec: number;
  /** Grace for SE0–SE1 approvals (in-sandbox tool calls the shell analyzer flagged, e.g. inline `node -e`): the agent's
   * hook waits on them inline, so the long grace only stalls the run. Default: graceSec. */
  sandboxGraceSec?: number;
  maxRetries: number;
  /** `budget.extend` approvals autopilot grants per task (default 2); later ones stay human. */
  maxBudgetExtensions?: number;
  /** Segregation of duties for AI-drafted specs / plans (same policy as the Inbox; default T3). */
  selfApproval?: SelfApprovalPolicy;
  /** Consecutive failures of one item before `autopilot.failed` is recorded (default 3). */
  failureNoteAfter?: number;
  /** Autonomy by decision class (requester mode) + decision log; absent ⇒ autopilot work items only. */
  autonomy?: AutonomyPort;
  logger?: { info?(msg: string, data?: Record<string, unknown>): void; warn(msg: string, data?: Record<string, unknown>): void };
}

export interface AutopilotOutcome { itemId: string; workItemId: string; kind: InboxItem['kind']; outcome: 'decided' | 'skipped' | 'gave_up' | 'failed'; decision?: string; reason?: string }

const TERMINAL = new Set(['done', 'rolled_back', 'rejected', 'cancelled']);
export const AUTOPILOT_ASSUMPTION = '[autopilot assumption]';
export const AUTOPILOT_DEFAULT_ANSWER = 'No additional input from the requester: decide from the work item request and its attached documents, use sensible industry defaults, and state every assumption explicitly in the spec (to be confirmed).';
/** Default answer for task-scoped questions (graph interrupts of one task — not spec clarification). */
export const AUTOPILOT_TASK_DEFAULT_ANSWER = 'No additional input from the requester: continue with the most reasonable approach consistent with the approved spec and the task contract, keep the change minimal, and state every assumption explicitly in your output.';
export const BUDGET_EXTEND_ACTION = 'budget.extend';
/** "Answer in free text" placeholders are not answers: they mean "no option fits, write one". */
const isFreeTextPlaceholder = (o: { id: string; label: string }) => o.id === 'free_text' || /^answer in free text$/i.test(o.label.trim());
const isSandboxApproval = (item: InboxItem) => {
  const se = item.kind === 'approval' ? (item.payload as { sideEffectClass?: string }).sideEffectClass : undefined;
  return se === 'SE0' || se === 'SE1';
};
/**
 * Root-cause fingerprint of an escalation reason / question: ids, numbers and attempt counters removed, so "gates still
 * failing after 3 repair attempt(s): G2 …" and "… after 5 …" count as the same cause.
 */
export function reasonFingerprint(text: string): string {
  const norm = text.toLowerCase()
    .replace(/\b[a-z]{1,6}_[0-9a-z]{6,}\b/g, '#') // platform ids (t_…, q_…, ap_…)
    .replace(/\b[0-9a-f]{8,}\b/g, '#') // hashes
    .replace(/\d+(\.\d+)?/g, '#')
    .replace(/\s+/g, ' ').trim().slice(0, 200);
  return createHash('sha256').update(norm).digest('hex').slice(0, 16);
}

type Plan =
  | { kind: 'decide'; body: DecideBody; decision: string; why: string; gaveUp?: boolean }
  | { kind: 'skip'; reason: string; gaveUp?: boolean; quiet?: boolean }
  | { kind: 'done'; decision: string; why: string };

/** Who the decider acts for on one work item: legacy autopilot, or the autonomy policy of a requester-mode project. */
interface Actor { by: string; requester?: AutonomyContext }
/** Autonomy-policy verdict attached to a plan (requester mode) — written to the decision log. */
interface PolicyNote { classification: Classification; rule: string; reason: string; action: string; evidence: Record<string, unknown> }

export class AutopilotDecider {
  private readonly clock: Clock;
  private readonly events: EventSink;
  /** (tenant, item, event) already recorded — the idempotency key dedupes across restarts / replicas as well. */
  private readonly noted = new Set<string>();
  /** consecutive failures per tenant:item (item 17: a decision that throws every tick is reported once). */
  private readonly failures = new Map<string, number>();
  /** sweeps of one decider never overlap (the fast SE0–SE1 loop and the regular sweep share it). */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: AutopilotDeps) {
    this.clock = d.clock ?? systemClock;
    this.events = d.events ?? nullEventSink;
  }

  /**
   * Decides every eligible open Inbox item of the tenant's autopilot work items. One failing item never stops the rest.
   * `sandboxOnly`: only SE0–SE1 approvals (the fast loop).
   */
  sweep(tenantId: string, opts: { sandboxOnly?: boolean } = {}): Promise<AutopilotOutcome[]> {
    const run = this.chain.then(() => this.sweepNow(tenantId, opts));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async sweepNow(tenantId: string, opts: { sandboxOnly?: boolean }): Promise<AutopilotOutcome[]> {
    const now = this.clock.now().getTime();
    const graceMs = Math.max(0, this.d.graceSec) * 1000;
    const sandboxGraceMs = Math.max(0, this.d.sandboxGraceSec ?? this.d.graceSec) * 1000;
    const graceOf = (item: InboxItem) => (isSandboxApproval(item) ? sandboxGraceMs : graceMs);
    const open = (await this.d.inbox.list(tenantId, opts.sandboxOnly ? { status: 'open', kind: 'approval' } : { status: 'open' }))
      .filter((i) => !opts.sandboxOnly || isSandboxApproval(i))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const workItems = new Map<string, WorkItemRecord | null>();
    const actors = new Map<string, Actor | null>();
    const out: AutopilotOutcome[] = [];
    for (const item of open) {
      if (now - new Date(item.createdAt).getTime() < graceOf(item)) continue;
      if (now >= new Date(item.expiresAt).getTime()) continue; // the SLA sweep expires it
      const workItemId = item.workItemId ?? (item.taskId && this.d.workItemOfTask ? await this.d.workItemOfTask(tenantId, item.taskId).catch(() => undefined) : undefined);
      if (!workItemId) continue;
      if (!workItems.has(workItemId)) workItems.set(workItemId, await this.d.workItems.get(tenantId, workItemId).catch(() => null));
      const wi = workItems.get(workItemId);
      if (!wi || TERMINAL.has(wi.status)) continue;
      if (!actors.has(workItemId)) actors.set(workItemId, await this.actorOf(tenantId, wi));
      const actor = actors.get(workItemId);
      if (!actor) continue;
      const fkey = `${tenantId}:${item.itemId}`;
      try {
        const r = await this.handle(tenantId, item, wi, actor);
        this.failures.delete(fkey);
        if (r) out.push(r);
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        // typically a human (or the chat assistant) decided the item concurrently: nothing to do. An item failing on
        // every tick (not authorised, package mismatch, listener error …) is reported once as `autopilot.failed`.
        const n = (this.failures.get(fkey) ?? 0) + 1;
        this.failures.set(fkey, n);
        if (this.failures.size > 10_000) this.failures.clear();
        this.d.logger?.warn('autopilot decision failed', { tenantId, itemId: item.itemId, workItemId, kind: item.kind, error: reason, consecutiveFailures: n });
        if (n >= (this.d.failureNoteAfter ?? 3)) await this.noteOnce(tenantId, item, wi, actor.by, 'autopilot.failed', { reason, consecutiveFailures: n }).catch(() => undefined);
        out.push({ itemId: item.itemId, workItemId, kind: item.kind, outcome: 'failed', reason });
      }
    }
    return out;
  }

  /** Legacy autopilot (work item flag) or the autonomy policy of a requester-mode project (it wins). */
  private async actorOf(tenantId: string, wi: WorkItemRecord): Promise<Actor | null> {
    const ctx = this.d.autonomy ? await this.d.autonomy.contextFor(tenantId, wi.workItemId).catch(() => null) : null;
    if (ctx?.mode === 'requester') {
      const by = ctx.onBehalfOf ?? wi.autopilotBy;
      return by ? { by, requester: ctx } : null;
    }
    return wi.autopilot && wi.autopilotBy ? { by: wi.autopilotBy } : null;
  }

  private async handle(tenantId: string, item: InboxItem, wi: WorkItemRecord, actor: Actor): Promise<AutopilotOutcome | undefined> {
    const { by } = actor;
    const { plan, policy } = await this.plan(tenantId, item, wi, actor);
    const base = { itemId: item.itemId, workItemId: wi.workItemId, kind: item.kind };
    if (plan.kind === 'skip') {
      if (plan.quiet) return undefined;
      const type = plan.gaveUp ? 'autopilot.gave_up' : 'autopilot.skipped';
      const first = await this.noteOnce(tenantId, item, wi, by, type, { reason: plan.reason, needsHuman: true });
      if (first && policy && actor.requester) await this.log(tenantId, item, wi, actor, policy, 'asked_user', plan.reason);
      if (first) this.d.logger?.warn('autopilot left an Inbox item to a human', { tenantId, itemId: item.itemId, workItemId: wi.workItemId, kind: item.kind, reason: plan.reason });
      return { ...base, outcome: plan.gaveUp ? 'gave_up' : 'skipped', reason: plan.reason };
    }
    if (plan.kind === 'done') {
      await this.emit(tenantId, item, wi, by, 'autopilot.decided', { decision: plan.decision, rationale: plan.why, enabledBy: by }, `autopilot.decided:${item.itemId}`);
      return { ...base, outcome: 'decided', decision: plan.decision };
    }
    const rationale = actor.requester
      ? `Autonomy policy (requester mode, ${policy?.rule ?? 'technical'}; on behalf of ${by}): ${plan.why}`
      : `Autopilot (Autonomous mode, enabled by ${by}): ${plan.why}`;
    await this.d.lifecycle.decide(tenantId, item.itemId, mintAutopilotPrincipal(by), { ...plan.body, rationale });
    await this.emit(tenantId, item, wi, by, 'autopilot.decided', { decision: plan.decision, rationale, enabledBy: by, ...(actor.requester ? { mode: 'requester', rule: policy?.rule } : {}) }, `autopilot.decided:${item.itemId}`);
    if (policy && actor.requester) {
      const outcome: DecisionOutcome = item.kind === 'approval' ? 'auto_approved' : item.kind === 'question' ? 'auto_answered' : 'auto_resolved';
      await this.log(tenantId, item, wi, actor, { ...policy, evidence: { ...policy.evidence, decision: plan.decision } }, outcome, plan.why);
    }
    if (plan.gaveUp) await this.noteOnce(tenantId, item, wi, by, 'autopilot.gave_up', { reason: plan.why, decision: plan.decision });
    this.d.logger?.info?.('autopilot decided inbox item', { tenantId, itemId: item.itemId, workItemId: wi.workItemId, kind: item.kind, decision: plan.decision });
    return { ...base, outcome: plan.gaveUp ? 'gave_up' : 'decided', decision: plan.decision };
  }

  /** Decision log entry (requester mode); best effort — the decision itself already happened (or was left open). */
  private async log(tenantId: string, item: InboxItem, wi: WorkItemRecord, actor: Actor, p: PolicyNote, outcome: DecisionOutcome, why: string) {
    const ctx = actor.requester!;
    await this.d.autonomy?.record(tenantId, {
      projectId: wi.projectId, runId: ctx.runId ?? null, workItemId: wi.workItemId, inboxItemId: item.itemId, action: p.action,
      decisionClass: p.classification.decisionClass, subtype: p.classification.subtype ?? null, rule: p.rule, outcome, mode: 'requester', reversible: p.classification.reversible,
      evidence: { kind: item.kind, ...(item.taskId ? { taskId: item.taskId } : {}), ...p.evidence }, reason: `${p.reason}${why ? ` — ${why}` : ''}`.slice(0, 2000),
      decidedBy: outcome === 'asked_user' ? 'policy:requester-mode' : `${AUTOPILOT_REF_PREFIX}${actor.by}`,
    }).catch((e: unknown) => this.d.logger?.warn('autonomy decision log failed', { tenantId, itemId: item.itemId, error: e instanceof Error ? e.message : String(e) }));
  }

  private async plan(tenantId: string, item: InboxItem, wi: WorkItemRecord, actor: Actor): Promise<{ plan: Plan; policy?: PolicyNote }> {
    if (actor.requester) return this.planRequester(tenantId, item, wi, actor);
    if (item.kind === 'question') return { plan: await this.planQuestion(tenantId, item) };
    if (item.kind === 'approval') return { plan: await this.planApproval(tenantId, item, wi, actor.by) };
    return { plan: await this.planEscalation(tenantId, item, wi, actor.by) };
  }

  /** Requester mode: classify, leave business-critical items to the requester, decide the rest like autopilot. */
  private async planRequester(tenantId: string, item: InboxItem, wi: WorkItemRecord, actor: Actor): Promise<{ plan: Plan; policy?: PolicyNote }> {
    const ctx = actor.requester!;
    if (item.kind === 'question') {
      const q = item.payload as QuestionPayload;
      const v = decideQuestion(ctx, { question: q.question, ...(item.taskId ? { taskScoped: true } : {}) });
      const policy: PolicyNote = { classification: v.classification, rule: v.rule, reason: v.reason, action: item.taskId ? 'question:task' : `question:${ctx.level ?? 'story'}`, evidence: { question: q.question.slice(0, 500) } };
      if (!v.auto) return { plan: { kind: 'skip', reason: v.reason }, policy };
      return { plan: await this.planQuestion(tenantId, item), policy };
    }
    if (item.kind === 'approval') {
      const a = item.approvalId ? await this.d.inbox.getApproval(tenantId, item.approvalId) : null;
      if (!a) return { plan: { kind: 'skip', reason: 'approval record missing' } };
      const pkg = a.package as ApprovalPackage;
      const tier = (pkg as { risk?: { tier?: RiskTier } }).risk?.tier ?? ctx.tier;
      const v = decideApproval(ctx, { action: a.action, sideEffectClass: a.sideEffectClass, ...(tier ? { tier } : {}), ...(pkg.twoPersonRule ? { twoPersonRule: true } : {}) });
      const policy: PolicyNote = { classification: v.classification, rule: v.rule, reason: v.reason, action: a.action,
        evidence: { approvalId: a.approvalId, sideEffectClass: a.sideEffectClass, ...(tier ? { tier } : {}), packageHash: a.packageHash, ...(v.rule === 'covered_by_prd_confirmation' ? { prdConfirmed: true, runId: ctx.runId } : {}),
          ...(a.action.startsWith('qa_signoff') ? { gq: 'requested only when every other GQ check passes (tasks, verifier, AC proof, no blocking bug)' } : {}) } };
      if (!v.auto) return { plan: { kind: 'skip', reason: v.reason }, policy };
      return { plan: await this.planApproval(tenantId, item, wi, actor.by), policy };
    }
    const e = item.payload as EscalationPayload;
    // project-level escalations (ProjectLifecycle: a story exhausted its rework, budget / deadline reached) are the requester's
    const c: Classification = ctx.level === 'epic' || ctx.level === 'feature'
      ? { decisionClass: 'business_critical', subtype: 'requirements', rule: 'project_level_escalation', reversible: true }
      : classifyEscalation({ reason: e.reason, source: e.source });
    const policy: PolicyNote = { classification: c, rule: c.rule, reason: c.decisionClass === 'business_critical' ? `business-critical escalation (${c.subtype}): the requester decides` : 'technical failure: bounded retry / replan by policy',
      action: `escalation:${e.source}`, evidence: { reason: e.reason.slice(0, 500), source: e.source } };
    if (c.decisionClass === 'business_critical' && e.origin !== 'harness') return { plan: { kind: 'skip', reason: policy.reason }, policy };
    return { plan: await this.planEscalation(tenantId, item, wi, actor.by), policy };
  }

  private async planQuestion(tenantId: string, item: InboxItem): Promise<Plan> {
    const q = item.payload as QuestionPayload;
    if (item.taskId) {
      // graph interrupts of one task (typically after a harness escalation): answering the same question again and
      // again re-runs the same failing session — bounded per task and question fingerprint
      const fp = reasonFingerprint(q.question);
      const used = (await this.d.inbox.list(tenantId, { taskId: item.taskId, kind: 'question' }))
        .filter((i) => i.itemId !== item.itemId && i.status === 'answered' && i.response?.by.startsWith(AUTOPILOT_REF_PREFIX) && reasonFingerprint((i.payload as QuestionPayload).question) === fp).length;
      if (used >= Math.max(0, this.d.maxRetries)) return { kind: 'skip', gaveUp: true, reason: `answered this question ${used} time(s) for task ${item.taskId} (max ${this.d.maxRetries}) — left to a human` };
    }
    const real = q.options.filter((o) => !isFreeTextPlaceholder(o));
    const opt = real.find((o) => o.id === q.recommendedOptionId) ?? real[0];
    if (opt) {
      const rec = opt.id === q.recommendedOptionId;
      return { kind: 'decide', decision: opt.id, why: `${rec ? 'recommended' : 'first'} option "${opt.label}" assumed`,
        body: { decision: 'answer', optionId: opt.id, answer: `${AUTOPILOT_ASSUMPTION} ${opt.label}${opt.description ? ` — ${opt.description}` : ''}` } };
    }
    const placeholder = q.options.find(isFreeTextPlaceholder);
    if (q.allowFreeText || placeholder) {
      const text = item.taskId ? AUTOPILOT_TASK_DEFAULT_ANSWER : AUTOPILOT_DEFAULT_ANSWER;
      return { kind: 'decide', decision: 'free_text', why: item.taskId ? 'no options: continue with reasonable defaults' : 'no options: project defaults assumed',
        body: { decision: 'answer', ...(placeholder ? { optionId: placeholder.id } : {}), answer: `${AUTOPILOT_ASSUMPTION} ${text}` } };
    }
    return { kind: 'skip', reason: 'question has no options and no free text allowed' };
  }

  private async planApproval(tenantId: string, item: InboxItem, _wi: WorkItemRecord, by: string): Promise<Plan> {
    const a = item.approvalId ? await this.d.inbox.getApproval(tenantId, item.approvalId) : null;
    if (!a) return { kind: 'skip', reason: 'approval record missing' };
    const pkg = a.package as ApprovalPackage;
    if (STAGE_GATE_ACTION.test(a.action)) return { kind: 'skip', reason: `${a.action} is an SDLC stage gate: the requester approves it or asks for changes` };
    if (requiredApprovals(a.sideEffectClass, pkg) > 1) {
      return { kind: 'skip', reason: `${a.action} (${a.sideEffectClass}${pkg.twoPersonRule ? ', two-person rule' : ''}) needs two distinct human approvers` };
    }
    const tier = (pkg as { risk?: { tier?: RiskTier } }).risk?.tier;
    if (AI_AUTHORED_ACTION.test(a.action) && a.requestedBy === by && !requesterMayApprove(a.action, tier, this.d.selfApproval)) {
      return { kind: 'skip', reason: `${a.action} at ${tier ?? 'unknown tier'} needs an approver other than the submitter (${by}) — segregation of duties` };
    }
    if (a.action === BUDGET_EXTEND_ACTION && a.taskId) {
      const max = Math.max(0, this.d.maxBudgetExtensions ?? 2);
      let granted = 0;
      for (const i of await this.d.inbox.list(tenantId, { taskId: a.taskId, kind: 'approval', status: 'decided' })) {
        if (!i.approvalId || !i.response?.by.startsWith(AUTOPILOT_REF_PREFIX)) continue;
        const x = await this.d.inbox.getApproval(tenantId, i.approvalId);
        if (x?.action === BUDGET_EXTEND_ACTION && x.decision === 'approved') granted++;
      }
      if (granted >= max) return { kind: 'skip', gaveUp: true, reason: `already granted ${granted} in-session budget extension(s) for task ${a.taskId} (max ${max}) — further budget needs a human` };
    }
    return { kind: 'decide', decision: 'approve', why: `${a.action} (${a.sideEffectClass}) approved — single-approver action`, body: { decision: 'approve', packageHash: a.packageHash } };
  }

  private async planEscalation(tenantId: string, item: InboxItem, wi: WorkItemRecord, by: string): Promise<Plan> {
    const e = item.payload as EscalationPayload;
    const ids = e.options.map((o) => o.id);
    if (e.origin === 'harness') {
      // informational: the orchestrator turns the same harness outcome into its own question (which supersedes this
      // item); no workflow waits on it, so it never spends the retry budget and is never answered with `cancel`
      const pick = ids.includes('retry') ? 'retry' : (ids.find((x) => x !== 'cancel') ?? undefined);
      return { kind: 'decide', decision: pick ?? 'acknowledged', why: `harness escalation acknowledged (${e.reason.slice(0, 200)}); the orchestrator decides the task's next step`,
        body: { decision: 'resolve', ...(pick ? { optionId: pick } : {}), answer: `[autopilot] ${pick ?? 'acknowledged'}` } };
    }
    const original = typeof e.diagnosis?.inbox_item_id === 'string' ? e.diagnosis.inbox_item_id : e.escalatedFromItemId;
    if (original && original !== item.itemId && this.d.inbox.getItem) {
      const orig = await this.d.inbox.getItem(tenantId, original).catch(() => null);
      // the escalated item is still open: it is decided on its own (or left to a human, e.g. two-person) — the
      // orchestrator's wait matches a decision of either item, so nothing to do here
      if (orig?.status === 'open') return { kind: 'skip', quiet: true, reason: `escalation of the open item ${original}` };
      // already decided: the orchestrator escalated because the decision's signal never arrived — re-deliver it
      if (orig && (orig.status === 'decided' || orig.status === 'answered') && this.d.lifecycle.resignal) {
        if (await this.d.lifecycle.resignal(tenantId, original, `${AUTOPILOT_REF_PREFIX}${by}`)) {
          await this.d.inbox.cancel?.(tenantId, item.itemId, `${AUTOPILOT_REF_PREFIX}${by}`, `decision of ${original} re-delivered to the orchestrator`).catch(() => undefined);
          return { kind: 'done', decision: 'resignal', why: `the decision of ${original} was re-delivered (its signal had been lost)` };
        }
      }
    }
    const fp = reasonFingerprint(e.reason);
    const scope = item.taskId ?? wi.workItemId;
    const prior = (await this.d.inbox.list(tenantId, { workItemId: wi.workItemId, kind: 'escalation' }))
      .filter((i) => i.itemId !== item.itemId && i.status === 'answered' && i.response?.by.startsWith(AUTOPILOT_REF_PREFIX) && (i.payload as EscalationPayload).origin !== 'harness'
        && (i.response.optionId ?? i.response.text) !== 'cancel');
    const used = prior.filter((i) => (i.taskId ?? wi.workItemId) === scope && reasonFingerprint((i.payload as EscalationPayload).reason) === fp).length;
    // backstop across causes: a work item that keeps escalating for ever-new reasons still ends
    const overall = prior.length;
    const max = Math.max(0, this.d.maxRetries);
    const overallMax = max * 4;
    if (used >= max || overall >= overallMax) {
      const why = used >= max
        ? `gave up after ${used} autopilot decision(s) for this cause on ${item.taskId ? `task ${item.taskId}` : 'the work item'} (max ${max})`
        : `gave up after ${overall} autopilot escalation decision(s) on the work item (max ${overallMax})`;
      if (ids.includes('cancel')) return { kind: 'decide', decision: 'cancel', why: `${why}: cancelling`, gaveUp: true, body: { decision: 'resolve', optionId: 'cancel', answer: `[autopilot] cancel — ${why}` } };
      if (!ids.length) return { kind: 'decide', decision: 'cancel', why: `${why}: cancelling`, gaveUp: true, body: { decision: 'resolve', answer: 'cancel' } };
      return { kind: 'skip', gaveUp: true, reason: `${why}; no cancel option — left to a human` };
    }
    const pick = (e.recommendedOptionId && ids.includes(e.recommendedOptionId) ? e.recommendedOptionId : undefined)
      ?? ['retry', 'replan'].find((x) => ids.includes(x)) ?? ids[0];
    const attempt = `autopilot decision ${used + 1}/${max} for this cause`;
    if (!pick) return { kind: 'decide', decision: 'retry', why: `no options: retry (${attempt})`, body: { decision: 'resolve', answer: 'retry' } };
    const why = `${pick === e.recommendedOptionId ? 'recommended option' : 'option'} "${pick}" chosen (${attempt}; escalation: ${e.reason.slice(0, 200)})`;
    return { kind: 'decide', decision: pick, why, body: { decision: 'resolve', optionId: pick, answer: `[autopilot] ${pick}` } };
  }

  /** Emits `type` once per item; true when it was emitted now. */
  private async noteOnce(tenantId: string, item: InboxItem, wi: WorkItemRecord, by: string, type: string, payload: Record<string, unknown>): Promise<boolean> {
    const key = `${type}:${item.itemId}`;
    if (this.noted.has(`${tenantId}:${key}`)) return false;
    await this.emit(tenantId, item, wi, by, type, payload, key);
    this.noted.add(`${tenantId}:${key}`);
    if (this.noted.size > 10_000) this.noted.clear();
    this.d.logger?.info?.(`${type}`, { tenantId, itemId: item.itemId, workItemId: wi.workItemId, ...payload });
    return true;
  }

  private emit(tenantId: string, item: InboxItem, wi: WorkItemRecord, by: string, eventType: string, payload: Record<string, unknown>, idempotencyKey: string) {
    return this.events.emit({
      eventType, tenantId, actor: `${AUTOPILOT_REF_PREFIX}${by}`, projectId: wi.projectId, workItemId: wi.workItemId, ...(item.taskId ? { taskId: item.taskId } : {}),
      payload: { itemId: item.itemId, kind: item.kind, workItemId: wi.workItemId, ...(item.approvalId ? { approvalId: item.approvalId } : {}), ...payload }, idempotencyKey,
    });
  }
}
