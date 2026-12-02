/**
 * AutonomyService — project autonomy mode, the autonomy context of a work item and the append-only decision log
 * (work.autonomy_decisions, 0045). Every policy decision also emits `autonomy.decided` (same transaction).
 */
import type { Db } from '../db/db.js';
import { PlatformError } from '../common/errors.js';
import { RiskTier } from '../common/contracts.js';
import { systemClock, type Clock } from '../common/util.js';
import { nullEventSink, type EventSink } from '../events/sink.js';
import type { AutonomyContext, AutonomyMode } from './autonomy.js';
import { decisionIdOf, PgProjectRunStore, type AutonomyDecisionRecord, type NewAutonomyDecision } from './store.js';

/** What the autopilot decider and the evidence module need (narrow port; fakes in unit tests). */
export interface AutonomyPort {
  contextFor(tenantId: string, workItemId: string): Promise<AutonomyContext | null>;
  record(tenantId: string, d: NewAutonomyDecision): Promise<void>;
}

export class AutonomyService implements AutonomyPort {
  private readonly store = new PgProjectRunStore();
  private readonly clock: Clock;
  private readonly events: EventSink;
  constructor(private readonly d: { db: Db; events?: EventSink; clock?: Clock }) {
    this.clock = d.clock ?? systemClock;
    this.events = d.events ?? nullEventSink;
  }

  async getMode(tenantId: string, projectId: string) {
    const m = await this.d.db.withTenant(tenantId, (tx) => this.store.projectMode(tx, projectId));
    if (!m) throw new PlatformError('NOT_FOUND', `project ${projectId} not found`);
    return { projectId, ...m };
  }

  async setMode(tenantId: string, projectId: string, mode: AutonomyMode, by: string) {
    const at = this.clock.now().toISOString();
    await this.d.db.withTenant(tenantId, async (tx) => {
      const prev = await this.store.projectMode(tx, projectId);
      if (!prev) throw new PlatformError('NOT_FOUND', `project ${projectId} not found`);
      await this.store.setProjectMode(tx, projectId, mode, by, at);
      if (prev.mode !== mode) await this.events.emit({ eventType: 'project.autonomy_mode_changed', tenantId, projectId, actor: by, payload: { from: prev.mode, to: mode } }, { tenantId, tx });
    });
    return this.getMode(tenantId, projectId);
  }

  /**
   * Autonomy context of a work item: the project's mode (a project run's own mode wins for the stories under its epic),
   * the tier, the backlog level and whether the requester confirmed the PRD of the run / epic the item belongs to.
   */
  async contextFor(tenantId: string, workItemId: string): Promise<AutonomyContext | null> {
    return this.d.db.withTenant(tenantId, async (tx) => {
      const chain = await this.store.chain(tx, workItemId);
      const self = chain[0];
      if (!self) return null;
      const project = await this.store.projectMode(tx, self.projectId);
      const run = await this.store.runOfEpics(tx, chain.map((c) => c.workItemId));
      const mode: AutonomyMode = run?.mode ?? project?.mode ?? 'supervised';
      const tier = RiskTier.safeParse(self.tier);
      const level = self.level === 'epic' || self.level === 'feature' ? self.level : 'story';
      const onBehalfOf = run?.requestedBy ?? project?.by ?? undefined;
      return {
        mode, projectId: self.projectId, level, prdConfirmed: !!run?.prdConfirmedAt,
        ...(tier.success ? { tier: tier.data } : {}), ...(run ? { runId: run.runId } : {}), ...(run?.epicWorkItemId ? { epicId: run.epicWorkItemId } : {}),
        ...(onBehalfOf ? { onBehalfOf } : {}),
      };
    });
  }

  /** Appends a decision (idempotent by its deterministic id) + `autonomy.decided`. */
  async record(tenantId: string, input: NewAutonomyDecision): Promise<void> {
    const rec: AutonomyDecisionRecord = { ...input, tenantId, decisionId: input.decisionId ?? decisionIdOf(input), createdAt: this.clock.now().toISOString() };
    await this.d.db.withTenant(tenantId, async (tx) => {
      if (!(await this.store.insertDecision(tx, rec))) return;
      await this.events.emit({
        eventType: 'autonomy.decided', tenantId, actor: rec.decidedBy, ...(rec.projectId ? { projectId: rec.projectId } : {}), ...(rec.workItemId ? { workItemId: rec.workItemId } : {}),
        payload: { decisionId: rec.decisionId, action: rec.action, decisionClass: rec.decisionClass, subtype: rec.subtype, rule: rec.rule, outcome: rec.outcome, mode: rec.mode, reversible: rec.reversible, runId: rec.runId, inboxItemId: rec.inboxItemId },
        idempotencyKey: `autonomy.decided:${rec.decisionId}`,
      }, { tenantId, tx });
    });
  }

  list(tenantId: string, q: { projectId?: string; runId?: string; workItemIds?: string[]; limit?: number }) {
    return this.d.db.withTenant(tenantId, (tx) => this.store.listDecisions(tx, q));
  }
}
