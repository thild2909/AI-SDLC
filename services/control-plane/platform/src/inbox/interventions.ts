/** Intervention Logger — docs/06 §8: every human intervention is data (closed type/reason enums) feeding the HIR KPI. */
import { InterventionReason, InterventionType } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';
import type { TxContext } from '../common/tx.js';
import { newId, systemClock, type Clock } from '../common/util.js';
import { nullEventSink, type EventSink } from '../events/sink.js';
import type { InboxStore, InterventionFilter, InterventionRecord } from './types.js';

export interface RecordInterventionInput {
  type: string; reasonCode: string; actor: string; taskId?: string; workItemId?: string; linkedAttribution?: string; durationMin?: number; payloadRef?: string;
}
export interface InterventionMetrics {
  totalInterventions: number; tasksConsidered: number; tasksWithIntervention: number; interventionsPerTask: number; taskInterventionRate: number;
  perTask: Record<string, number>; byReason: Record<string, number>; byType: Record<string, number>; totalDurationMin: number; withoutTask: number;
}
const zeroed = (keys: readonly string[]) => Object.fromEntries(keys.map((k) => [k, 0])) as Record<string, number>;

/** `taskIds` = population of tasks executed in the window (the inbox cannot know tasks that never needed a human). */
export function computeInterventionMetrics(ivs: InterventionRecord[], population: { taskIds: string[] }): InterventionMetrics {
  const tasks = new Set(population.taskIds);
  const perTask: Record<string, number> = Object.fromEntries([...tasks].map((t) => [t, 0]));
  const byReason = zeroed(InterventionReason.options); const byType = zeroed(InterventionType.options);
  let totalDurationMin = 0; let withoutTask = 0; let inPop = 0;
  for (const iv of ivs) {
    byReason[iv.reasonCode] = (byReason[iv.reasonCode] ?? 0) + 1; byType[iv.type] = (byType[iv.type] ?? 0) + 1; totalDurationMin += iv.durationMin ?? 0;
    if (!iv.taskId) { withoutTask += 1; continue; }
    if (tasks.has(iv.taskId)) { perTask[iv.taskId] = (perTask[iv.taskId] ?? 0) + 1; inPop += 1; }
  }
  const tasksWithIntervention = Object.values(perTask).filter((n) => n > 0).length;
  return { totalInterventions: ivs.length, tasksConsidered: tasks.size, tasksWithIntervention, interventionsPerTask: tasks.size ? inPop / tasks.size : 0, taskInterventionRate: tasks.size ? tasksWithIntervention / tasks.size : 0, perTask, byReason, byType, totalDurationMin, withoutTask };
}

export class InterventionLogger {
  constructor(private readonly store: InboxStore, private readonly events: EventSink = nullEventSink, private readonly clock: Clock = systemClock) {}

  record(tenantId: string, input: RecordInterventionInput, outer?: TxContext): Promise<InterventionRecord> {
    const type = InterventionType.safeParse(input.type);
    if (!type.success) throw new PlatformError('BAD_INPUT', `unknown intervention type '${String(input.type)}'`, 'INVALID_INPUT');
    const reason = InterventionReason.safeParse(input.reasonCode);
    if (!reason.success) throw new PlatformError('BAD_INPUT', `unknown intervention reason '${String(input.reasonCode)}'`, 'INVALID_INPUT');
    if (!input.actor) throw new PlatformError('BAD_INPUT', 'intervention actor is required', 'INVALID_INPUT');
    if (input.durationMin !== undefined && !(input.durationMin >= 0)) throw new PlatformError('BAD_INPUT', 'durationMin must be ≥ 0', 'INVALID_INPUT');
    if (!input.taskId && !input.workItemId) throw new PlatformError('BAD_INPUT', 'intervention must reference a task or a work item', 'INVALID_INPUT');
    const iv: InterventionRecord = {
      interventionId: newId('iv'), tenantId, type: type.data, actor: input.actor, reasonCode: reason.data, createdAt: this.clock.now().toISOString(),
      ...(input.taskId ? { taskId: input.taskId } : {}), ...(input.workItemId ? { workItemId: input.workItemId } : {}), ...(input.linkedAttribution ? { linkedAttribution: input.linkedAttribution } : {}),
      ...(input.durationMin !== undefined ? { durationMin: input.durationMin } : {}), ...(input.payloadRef ? { payloadRef: input.payloadRef } : {}),
    };
    return this.store.runInTx(tenantId, async (ctx) => {
      await this.store.insertIntervention(ctx, iv);
      await this.events.emit({
        eventType: 'intervention.recorded', tenantId, ...(iv.taskId ? { taskId: iv.taskId } : {}), ...(iv.workItemId ? { workItemId: iv.workItemId } : {}), actor: iv.actor,
        payload: { interventionId: iv.interventionId, type: iv.type, reasonCode: iv.reasonCode, durationMin: iv.durationMin ?? null, linkedAttribution: iv.linkedAttribution ?? null },
        idempotencyKey: `intervention.recorded:${iv.interventionId}`,
      }, ctx);
      return iv;
    }, outer);
  }
  list(tenantId: string, filter: InterventionFilter = {}) { return this.store.runInTx(tenantId, (ctx) => this.store.listInterventions(ctx, filter)); }
  async metrics(tenantId: string, population: { taskIds: string[] }, window: Pick<InterventionFilter, 'since' | 'until'> = {}) { return computeInterventionMetrics(await this.list(tenantId, window), population); }
}
