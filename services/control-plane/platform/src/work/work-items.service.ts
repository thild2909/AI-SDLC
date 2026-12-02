/** Work item intake + lifecycle (docs/03 §6.1). */
import { TIER_PROFILES, WorkItem, compareAutonomy, compareRisk, type AutonomyLevel, type DecidedBy, type RiskTier, type WorkItemKind, type WorkItemStatus } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import { actorRef, type Actor, type TxContext } from '../common/tx.js';
import { newId, systemClock, type Clock } from '../common/util.js';
import { nullEventSink, type EventSink } from '../events/sink.js';
import { checkWorkItemTransition, type WorkItemTransitionContext } from './state-machines.js';
import type { BacklogLevel, MoscowPriority, WorkItemListQuery, WorkItemRecord, WorkStore } from './types.js';

/** Allowed parent levels per backlog level (epic → feature → story; stories may hang directly under an epic). */
export const ALLOWED_PARENT_LEVELS: Record<BacklogLevel, readonly BacklogLevel[]> = { epic: [], feature: ['epic'], story: ['epic', 'feature'] };
export interface BacklogFields { level?: BacklogLevel; parentWorkItemId?: string; priority?: MoscowPriority; valueScore?: number }

export interface CreateWorkItemInput {
  projectId: string; kind: WorkItemKind; title: string; description?: string;
  riskTier?: RiskTier; riskOverrideBy?: string; requestedAutonomy?: AutonomyLevel; touchedPaths?: string[];
  riskFloor?: RiskTier; ambiguityScore?: number; createdBy: string; workItemId?: string;
  /** Autopilot from the start (console Autonomous mode): autopilot_by = createdBy. */
  autopilot?: boolean;
  /** Product backlog placement (migration 0037); absent ⇒ a root story without priority. */
  backlog?: BacklogFields;
}

/** Rule-based risk floor from touched paths / kind (docs/03 §3.1). Raises, never lowers. */
const RISK_RULES: Array<{ tier: RiskTier; re: RegExp; why: string }> = [
  { tier: 'T3', re: /(^|\/)(auth|authn|authz|security|crypto|payments?|billing|iam)(\/|$)/i, why: 'touches security/payment code' },
  { tier: 'T3', re: /(^|\/)(migrations?|schema)(\/|$)|\.sql$/i, why: 'touches database schema' },
  { tier: 'T2', re: /(^|\/)(infra|terraform|deploy|k8s|helm|\.github\/workflows)(\/|$)/i, why: 'touches infrastructure/CI' },
  { tier: 'T2', re: /(^|\/)(api|public|openapi|proto)(\/|$)/i, why: 'touches a public API' },
];
export function assessRisk(input: { kind: WorkItemKind; touchedPaths?: string[]; floor?: RiskTier }): { tier: RiskTier; reasons: string[] } {
  let tier: RiskTier = input.floor ?? 'T1';
  const reasons = [`floor ${tier}`];
  if (input.kind === 'incident' && compareRisk(tier, 'T2') < 0) { tier = 'T2'; reasons.push('incident'); }
  for (const p of input.touchedPaths ?? []) for (const r of RISK_RULES) if (r.re.test(p) && compareRisk(r.tier, tier) > 0) { tier = r.tier; reasons.push(`${p}: ${r.why}`); }
  return { tier, reasons };
}

/** Parent must exist, live in the same project and sit at an allowed level above the child (hierarchy is level-strict, so it cannot cycle). */
export function assertParent(level: BacklogLevel, projectId: string, parent: WorkItemRecord | null, parentId: string): asserts parent is WorkItemRecord {
  if (!parent) throw new PlatformError('NOT_FOUND', `parent work item ${parentId} not found`, 'INVALID_PARENT');
  if (parent.projectId !== projectId) throw new PlatformError('BAD_INPUT', `parent ${parentId} belongs to another project`, 'INVALID_PARENT');
  const pl = parent.level ?? 'story';
  if (!ALLOWED_PARENT_LEVELS[level].includes(pl)) {
    throw new PlatformError('BAD_INPUT', level === 'epic' ? 'an epic cannot have a parent' : `a ${level} can only be placed under ${ALLOWED_PARENT_LEVELS[level].join(' or ')} (parent ${parentId} is a ${pl})`, 'INVALID_PARENT');
  }
}

export class WorkItemService {
  constructor(private readonly store: WorkStore, private readonly events: EventSink = nullEventSink, private readonly clock: Clock = systemClock) {}

  create(tenantId: string, input: CreateWorkItemInput, actor: Actor, outer?: TxContext): Promise<WorkItemRecord> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const now = this.clock.now().toISOString();
      const assessed = assessRisk({ kind: input.kind, ...(input.touchedPaths ? { touchedPaths: input.touchedPaths } : {}), ...(input.riskFloor ? { floor: input.riskFloor } : {}) });
      let tier = assessed.tier;
      let decidedBy: DecidedBy = 'rule';
      if (input.riskTier && input.riskOverrideBy) { tier = input.riskTier; decidedBy = 'human'; }
      const cap = TIER_PROFILES[tier].maxAutonomy;
      const requested = input.requestedAutonomy ?? 'L1';
      const autonomy: AutonomyLevel = compareAutonomy(requested, cap) <= 0 ? requested : cap;
      const parsed = WorkItem.safeParse({
        workItemId: input.workItemId ?? newId('wi'), tenantId, projectId: input.projectId, kind: input.kind, title: input.title,
        description: input.description ?? '', riskTier: tier, riskDecidedBy: decidedBy, autonomy, status: 'intake',
        ambiguityScore: input.ambiguityScore, createdBy: input.createdBy, createdAt: now,
      });
      if (!parsed.success) throw new PlatformError('BAD_INPUT', `invalid work item: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`, 'INVALID_INPUT');
      const b = input.backlog ?? {};
      const level: BacklogLevel = b.level ?? 'story';
      if (b.parentWorkItemId) {
        const parent = await this.store.getWorkItem(ctx, b.parentWorkItemId);
        assertParent(level, input.projectId, parent, b.parentWorkItemId);
      } else if (b.parentWorkItemId !== undefined) throw new PlatformError('BAD_INPUT', 'parentWorkItemId must not be empty', 'INVALID_PARENT');
      if (b.valueScore !== undefined && !(Number.isFinite(b.valueScore) && b.valueScore >= 0 && b.valueScore <= 1000)) throw new PlatformError('BAD_INPUT', 'valueScore must be between 0 and 1000', 'INVALID_INPUT');
      const rec: WorkItemRecord = { ...parsed.data, updatedAt: now, autopilot: input.autopilot === true, ...(input.autopilot ? { autopilotBy: input.createdBy, autopilotSince: now } : {}),
        level, ...(b.parentWorkItemId ? { parentWorkItemId: b.parentWorkItemId } : {}), ...(b.priority ? { priority: b.priority } : {}), ...(b.valueScore !== undefined ? { valueScore: b.valueScore } : {}) };
      await this.store.insertWorkItem(ctx, rec);
      await this.events.emit({
        eventType: 'work_item.created', tenantId, projectId: rec.projectId, workItemId: rec.workItemId, actor: actorRef(actor),
        payload: { kind: rec.kind, title: rec.title, riskTier: rec.riskTier, riskDecidedBy: rec.riskDecidedBy, autonomy: rec.autonomy, autopilot: rec.autopilot, level: rec.level, parentWorkItemId: rec.parentWorkItemId ?? null, priority: rec.priority ?? null },
        idempotencyKey: `work_item.created:${rec.workItemId}`,
      }, ctx);
      if (rec.autopilot) {
        await this.events.emit({
          eventType: 'work_item.autopilot_changed', tenantId, projectId: rec.projectId, workItemId: rec.workItemId, actor: actorRef(actor),
          payload: { enabled: true, previous: false, by: input.createdBy }, idempotencyKey: `work_item.autopilot_changed:${rec.workItemId}:create`,
        }, ctx);
      }
      await this.events.emit({
        eventType: 'risk.assessed', tenantId, projectId: rec.projectId, workItemId: rec.workItemId, actor: actorRef(actor),
        payload: { tier: rec.riskTier, decidedBy: rec.riskDecidedBy, reasons: decidedBy === 'human' ? [...assessed.reasons, `override by ${input.riskOverrideBy}`] : assessed.reasons, autonomy },
      }, ctx);
      return rec;
    }, outer);
  }

  async get(tenantId: string, workItemId: string, outer?: TxContext): Promise<WorkItemRecord> {
    const wi = await this.store.runInTx(tenantId, (ctx) => this.store.getWorkItem(ctx, workItemId), outer);
    if (!wi) throw new PlatformError('NOT_FOUND', `work item ${workItemId} not found`, 'NOT_FOUND');
    return wi;
  }

  list(tenantId: string, q: WorkItemListQuery = {}) {
    return this.store.runInTx(tenantId, (ctx) => this.store.listWorkItems(ctx, q));
  }

  /**
   * Autopilot on/off (console Autonomous mode). `by` = principal ref of the caller; while on, inbox/autopilot.ts decides
   * the work item's Inbox items on behalf of `by`. A no-op change (already in that state) records nothing.
   */
  /**
   * The orchestrator re-assesses the risk tier at intake (Decision Plane over title + description); the work item
   * then shows and is governed by that tier. Only ever RAISES the tier (a human override or a higher intake tier stays).
   */
  async raiseRiskTier(tenantId: string, workItemId: string, tier: RiskTier, decidedBy: DecidedBy, outer?: TxContext): Promise<boolean> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const wi = await this.store.getWorkItem(ctx, workItemId);
      if (!wi || compareRisk(tier, wi.riskTier) <= 0 || wi.riskDecidedBy === 'human') return false;
      const at = this.clock.now().toISOString();
      if (!(await this.store.setWorkItemRiskTier(ctx, workItemId, { tier, decidedBy, at }))) return false;
      await this.events.emit({ eventType: 'work_item.risk_raised', tenantId, projectId: wi.projectId, workItemId, actor: 'orchestrator',
        payload: { from: wi.riskTier, to: tier, decidedBy } }, ctx);
      return true;
    }, outer);
  }

  setAutopilot(tenantId: string, workItemId: string, enabled: boolean, by: string, actor: Actor, outer?: TxContext): Promise<WorkItemRecord> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const wi = await this.store.getWorkItem(ctx, workItemId);
      if (!wi) throw new PlatformError('NOT_FOUND', `work item ${workItemId} not found`, 'NOT_FOUND');
      const previous = wi.autopilot === true;
      if (previous === enabled) return wi;
      const at = this.clock.now().toISOString();
      if (!(await this.store.setWorkItemAutopilot(ctx, workItemId, { enabled, by, at }))) throw new PlatformError('BUSY', `work item ${workItemId} changed concurrently`, 'CONCURRENT_MODIFICATION');
      await this.events.emit({
        eventType: 'work_item.autopilot_changed', tenantId, projectId: wi.projectId, workItemId, actor: actorRef(actor),
        payload: { enabled, previous, by, status: wi.status },
      }, ctx);
      const next: WorkItemRecord = { ...wi, autopilot: enabled, autopilotBy: by, updatedAt: at };
      if (enabled) next.autopilotSince = at; else delete next.autopilotSince;
      return next;
    }, outer);
  }

  transition(tenantId: string, workItemId: string, to: WorkItemStatus, tctx: WorkItemTransitionContext, outer?: TxContext): Promise<WorkItemRecord> {
    return this.store.runInTx(tenantId, async (ctx) => {
      const wi = await this.store.getWorkItem(ctx, workItemId);
      if (!wi) throw new PlatformError('NOT_FOUND', `work item ${workItemId} not found`, 'NOT_FOUND');
      const chk = checkWorkItemTransition(wi.status, to, tctx);
      if (!chk.ok) throw new PlatformError(chk.error === 'ACTOR_NOT_ALLOWED' ? 'PERMISSION_DENIED' : 'BAD_INPUT', chk.message, chk.error, { from: wi.status, to });
      const at = this.clock.now().toISOString();
      if (!(await this.store.updateWorkItemStatus(ctx, workItemId, wi.status, to, at))) throw new PlatformError('BUSY', `work item ${workItemId} changed concurrently`, 'CONCURRENT_MODIFICATION');
      await this.events.emit({
        eventType: 'work_item.state_changed', tenantId, projectId: wi.projectId, workItemId, actor: actorRef(tctx.actor),
        payload: { from: wi.status, to, reason: chk.reason, note: tctx.note ?? null, approvalId: tctx.approvalId ?? tctx.planApprovalId ?? null, evidenceIds: tctx.evidenceIds ?? [] },
        idempotencyKey: `work_item.state_changed:${workItemId}:${wi.status}->${to}:${wi.updatedAt}`,
      }, ctx);
      return { ...wi, status: to, updatedAt: at };
    }, outer);
  }
}
