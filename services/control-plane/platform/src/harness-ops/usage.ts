/**
 * Cost accounting entry point (docs/03 §5.1 AX8, docs/06 §4): the harness reports the CUMULATIVE usage of an agent run
 * as `usage.recorded` events (EventService.Append). The event and its budget charge commit in ONE transaction:
 *   append (hash-chained, idempotent) → HarnessBudgetService.accrue (cumulative − accrued, on every ancestor budget).
 * The charge runs under a savepoint: an unknown task or a broken budget hierarchy never blocks the event log (the
 * event still commits, `usage.accrual_failed` is recorded, and the next cumulative report catches up).
 */
import type { Db, SqlExecutor } from '../db/db.js';
import type { AppendInput } from '../events/chain.js';
import type { AppendResult, PgEventStore } from '../events/event-store.js';
import type { BudgetAmounts } from '../work/budget.js';
import type { HarnessBudgetService } from './budgets.js';

export const USAGE_EVENT = 'usage.recorded';

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/** Harness BudgetUsage JSON (snake_case) → cumulative budget amounts. */
export function cumulativeFrom(payload: unknown): BudgetAmounts {
  const u = (payload && typeof payload === 'object' ? (payload as Record<string, unknown>).usage : undefined) as Record<string, unknown> | undefined;
  if (!u || typeof u !== 'object') return {};
  const tokensIn = num(u.tokens_in) ?? num(u.tokensIn) ?? 0;
  const tokensOut = num(u.tokens_out) ?? num(u.tokensOut) ?? 0;
  const tokens = num(u.tokens) || tokensIn + tokensOut;
  const out: BudgetAmounts = { tokens };
  const usd = num(u.usd); if (usd !== undefined) out.usd = usd;
  const wall = num(u.wall_clock_sec) ?? num(u.wallClockSec); if (wall !== undefined) out.wallClockSec = wall;
  const calls = num(u.tool_calls) ?? num(u.toolCalls); if (calls !== undefined) out.toolCalls = calls;
  return out;
}

export interface UsageAccrualDeps { db: Pick<Db, 'withTenant'>; events: Pick<PgEventStore, 'append'>; budgets: Pick<HarnessBudgetService, 'accrue'> }

export class UsageAccrual {
  constructor(private readonly d: UsageAccrualDeps) {}

  append<P>(input: AppendInput<P>): Promise<AppendResult<P>> {
    return this.d.db.withTenant(input.tenantId, async (tx: SqlExecutor) => {
      const r = await this.d.events.append(input, tx);
      if (r.duplicate) return r;
      await tx.query('SAVEPOINT usage_accrual');
      try {
        await this.d.budgets.accrue(input.tenantId, { taskId: input.taskId ?? '', agentRunId: input.executionId ?? '', cumulative: cumulativeFrom(input.payload), actor: input.actor },
          { tenantId: input.tenantId, tx });
        await tx.query('RELEASE SAVEPOINT usage_accrual');
      } catch (e) {
        await tx.query('ROLLBACK TO SAVEPOINT usage_accrual');
        await this.d.events.append({ eventType: 'usage.accrual_failed', tenantId: input.tenantId, actor: 'system:budget', ...(input.taskId ? { taskId: input.taskId } : {}),
          ...(input.executionId ? { executionId: input.executionId } : {}), causationId: r.event.eventId, payload: { reason: e instanceof Error ? e.message.slice(0, 500) : String(e) } }, tx);
      }
      return r;
    });
  }
}
