/**
 * Cost accounting: harness `usage.recorded` (CUMULATIVE per agent run) → budget charges on the whole chain, idempotent
 * under replays / out-of-order reports; the PDP snapshot reports the scope closest to exhaustion (tenant/project caps
 * bite on every tool call); the event and its charge commit together, a failed charge never blocks the event log.
 */
import { describe, expect, it } from 'vitest';
import { PlatformError } from '../src/common/errors.js';
import { ManualClock } from '../src/common/util.js';
import { CollectingEventSink } from '../src/events/sink.js';
import { HarnessBudgetService, InMemoryBudgetRequestStore, type ScopeInfo, type ScopeResolver } from '../src/harness-ops/budgets.js';
import { UsageAccrual, cumulativeFrom } from '../src/harness-ops/usage.js';
import { InboxService } from '../src/inbox/inbox.service.js';
import { InterventionLogger } from '../src/inbox/interventions.js';
import { InMemoryInboxStore } from '../src/inbox/stores.js';
import { BudgetManager, InMemoryBudgetStore, chainBudget } from '../src/work/budget.js';

function world() {
  const clock = new ManualClock();
  const inboxStore = new InMemoryInboxStore();
  const events = new CollectingEventSink();
  const interventions = new InterventionLogger(inboxStore, events, clock);
  const inbox = new InboxService(inboxStore, { clock, events, interventions });
  const budgets = new BudgetManager(new InMemoryBudgetStore(), events, clock);
  const scopes: Record<string, ScopeInfo> = {
    'ta|task|t1': { kind: 'task', id: 't1', taskId: 't1', workItemId: 'wi1', projectId: 'p1', riskTier: 'T1', role: 'developer' },
    'ta|task|t2': { kind: 'task', id: 't2', taskId: 't2', workItemId: 'wi1', projectId: 'p1', riskTier: 'T1', role: 'qa' },
  };
  const resolver: ScopeResolver = { resolve: async (tenantId, s) => { const x = scopes[`${tenantId}|${s.kind}|${s.id}`]; if (!x) throw new PlatformError('NOT_FOUND', 'no such task'); return x; } };
  const svc = new HarnessBudgetService({ budgets, requests: new InMemoryBudgetRequestStore(), resolver, inbox, interventions, events, clock });
  return { budgets, svc, events };
}
const ctx = { tenantId: 'ta' };

describe('usage accrual', () => {
  it('parses the harness usage payload (snake_case, totals or in+out)', () => {
    expect(cumulativeFrom({ usage: { tokens_in: 100, tokens_out: 50, usd: 0.25, tool_calls: 3, wall_clock_sec: 12 } }))
      .toEqual({ tokens: 150, usd: 0.25, toolCalls: 3, wallClockSec: 12 });
    expect(cumulativeFrom({ usage: { tokens: 999, tokens_in: 1, tokens_out: 1 } }).tokens).toBe(999);
    expect(cumulativeFrom({ usage: { usd: -1, tool_calls: 'x' } })).toEqual({ tokens: 0 });
    expect(cumulativeFrom({})).toEqual({});
  });

  it('charges cumulative − accrued on every ancestor; replays and out-of-order reports never double-charge', async () => {
    const w = world();
    const c1 = await w.svc.accrue('ta', { taskId: 't1', agentRunId: 'ar1', cumulative: { tokens: 1000, usd: 0.5, toolCalls: 4 } }, ctx);
    expect(c1.charged).toEqual({ tokens: 1000, usd: 0.5, toolCalls: 4 });
    expect((await w.svc.accrue('ta', { taskId: 't1', agentRunId: 'ar1', cumulative: { tokens: 1000, usd: 0.5, toolCalls: 4 } }, ctx)).charged).toEqual({});
    expect((await w.svc.accrue('ta', { taskId: 't1', agentRunId: 'ar1', cumulative: { tokens: 800, usd: 0.4 } }, ctx)).charged).toEqual({}); // stale report
    expect((await w.svc.accrue('ta', { taskId: 't1', agentRunId: 'ar1', cumulative: { tokens: 1500, usd: 0.75, toolCalls: 6 } }, ctx)).charged)
      .toEqual({ tokens: 500, usd: 0.25, toolCalls: 2 });
    // a retry is a new agent run of the same task: it accumulates on the task (retries cannot reset the spend)
    await w.svc.accrue('ta', { taskId: 't1', agentRunId: 'ar2', cumulative: { tokens: 200, usd: 0.1 } }, ctx);
    await w.svc.accrue('ta', { taskId: 't2', agentRunId: 'ar3', cumulative: { tokens: 300, usd: 0.15 } }, ctx);
    const spent = async (kind: 'tenant' | 'project' | 'work_item' | 'task' | 'agent_run', id: string) => (await w.budgets.get('ta', { kind, id }))!.spent;
    expect(await spent('agent_run', 'ar1')).toMatchObject({ tokens: 1500, usd: 0.75, toolCalls: 6 });
    expect(await spent('task', 't1')).toMatchObject({ tokens: 1700 });
    expect((await spent('task', 't1')).usd).toBeCloseTo(0.85);
    expect(await spent('work_item', 'wi1')).toMatchObject({ tokens: 2000 });
    expect(await spent('project', 'p1')).toMatchObject({ tokens: 2000 });
    expect(await spent('tenant', 'ta')).toMatchObject({ tokens: 2000 });
  });

  it('needs the task and agent run; unknown tasks are NOT_FOUND', async () => {
    const w = world();
    await expect(w.svc.accrue('ta', { taskId: '', agentRunId: 'ar1', cumulative: { tokens: 1 } }, ctx)).rejects.toMatchObject({ code: 'BAD_INPUT' });
    await expect(w.svc.accrue('ta', { taskId: 'nope', agentRunId: 'ar1', cumulative: { tokens: 1 } }, ctx)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('PDP snapshot: the scope closest to exhaustion wins (a tenant cap bites although the task has room)', async () => {
    const w = world();
    expect(await chainBudget(w.budgets, 'ta', 't1')).toBeUndefined(); // no budget yet: nothing to enforce
    await w.svc.accrue('ta', { taskId: 't1', agentRunId: 'ar1', cumulative: { tokens: 100, usd: 0.9 } }, ctx);
    expect(await chainBudget(w.budgets, 'ta', 't1')).toEqual({ spentUsd: 0.9, spentTokens: 100 }); // all unlimited
    await w.budgets.setLimits('ta', { kind: 'task', id: 't1' }, { usd: 10 }, { actor: 'user:lena' });
    await w.budgets.setLimits('ta', { kind: 'tenant', id: 'ta' }, { usd: 1 }, { actor: 'user:admin', reservePct: 0 });
    const snap = await chainBudget(w.budgets, 'ta', 't1');
    expect(snap).toMatchObject({ spentUsd: 0.9, limitUsd: 1, spentTokens: 100 });
  });
});

describe('UsageAccrual (event + charge in one transaction)', () => {
  function fakes(opts: { duplicate?: boolean; fail?: boolean } = {}) {
    const queries: string[] = []; const appended: string[] = []; const accrued: unknown[] = [];
    const tx = { query: async (sql: string) => { queries.push(sql); return { rows: [], rowCount: 0 }; } };
    const acc = new UsageAccrual({
      db: { withTenant: async (_t: string, fn: (tx: never) => Promise<unknown>) => fn(tx as never) } as never,
      events: { append: async (input: { eventType: string }) => { appended.push(input.eventType); return { event: { eventId: `ev${appended.length}` }, duplicate: !!opts.duplicate && input.eventType === 'usage.recorded' }; } } as never,
      budgets: { accrue: async (_t: string, input: unknown) => { if (opts.fail) throw new Error('broken hierarchy'); accrued.push(input); return { charged: {} }; } },
    });
    return { acc, queries, appended, accrued };
  }
  const input = { eventType: 'usage.recorded', tenantId: 'ta', actor: 'system:harness', taskId: 't1', executionId: 'ar1', payload: { usage: { tokens_in: 10, tokens_out: 5, usd: 0.01 } } };

  it('appends then accrues under a savepoint', async () => {
    const f = fakes();
    await f.acc.append(input);
    expect(f.appended).toEqual(['usage.recorded']);
    expect(f.accrued).toEqual([{ taskId: 't1', agentRunId: 'ar1', cumulative: { tokens: 15, usd: 0.01 }, actor: 'system:harness' }]);
    expect(f.queries).toEqual(['SAVEPOINT usage_accrual', 'RELEASE SAVEPOINT usage_accrual']);
  });

  it('a duplicate event is not charged again', async () => {
    const f = fakes({ duplicate: true });
    await f.acc.append(input);
    expect(f.accrued).toEqual([]);
  });

  it('a failed charge rolls back to the savepoint, records usage.accrual_failed, and keeps the event', async () => {
    const f = fakes({ fail: true });
    const r = await f.acc.append(input);
    expect(r.event.eventId).toBe('ev1');
    expect(f.queries).toEqual(['SAVEPOINT usage_accrual', 'ROLLBACK TO SAVEPOINT usage_accrual']);
    expect(f.appended).toEqual(['usage.recorded', 'usage.accrual_failed']);
  });
});
