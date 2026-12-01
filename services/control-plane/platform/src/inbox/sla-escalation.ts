/**
 * Inbox SLA breach → task escalation (docs/03 §6.2 `paused → escalated`, reason `sla_timeout`): a task waiting on an
 * inbox item whose SLA was breached is escalated in the sweep's transaction (the transition emits `task.state_changed`).
 */
import type { TxContext } from '../common/tx.js';
import type { WorkflowService } from '../work/workflows.service.js';
import type { InboxItem } from './types.js';

export function slaTaskEscalator(workflows: Pick<WorkflowService, 'getTask' | 'transitionTask'>, logger?: { warn(msg: string, data?: Record<string, unknown>): void }) {
  return async (item: InboxItem, ctx: TxContext): Promise<void> => {
    if (!item.taskId) return;
    try {
      const task = await workflows.getTask(item.tenantId, item.taskId, ctx);
      if (task.status !== 'paused') return;
      await workflows.transitionTask(item.tenantId, item.taskId, 'escalated', {
        actor: { kind: 'system', id: 'inbox-sla' }, reason: 'sla_timeout', note: `inbox item ${item.itemId} breached its SLA (level ${item.escalationLevel})`,
      }, ctx);
    } catch (e) {
      logger?.warn('SLA escalation of the waiting task failed', { tenantId: item.tenantId, taskId: item.taskId, itemId: item.itemId, error: e instanceof Error ? e.message : String(e) });
    }
  };
}
