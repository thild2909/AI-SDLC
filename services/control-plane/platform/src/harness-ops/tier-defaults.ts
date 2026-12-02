/**
 * Default per-task budget by risk tier — the budget the planner gives every task (docs/03 §3.1). Source of truth for
 * the planner is services/intelligence/ai/src/msn_ai/decision/profiles.py (TIER_PROFILES[*].budget, ported from
 * aeip plans.ts TIER_BUDGET); test/harness-ops.test.ts parses that file and fails if the two drift.
 * Raising a task / agent-run budget above these values needs a human approver (Inbox).
 */
import type { AgentRole, RiskTier } from '../common/contracts.js';

export interface TierBudget { tokens: number; usd: number; wallClockSec: number; toolCalls: number }

export const TIER_BUDGET: Readonly<Record<RiskTier, TierBudget>> = {
  T0: { tokens: 200_000, usd: 4, wallClockSec: 1800, toolCalls: 120 },
  T1: { tokens: 400_000, usd: 8, wallClockSec: 3600, toolCalls: 200 },
  T2: { tokens: 800_000, usd: 15, wallClockSec: 5400, toolCalls: 300 },
  T3: { tokens: 1_200_000, usd: 25, wallClockSec: 7200, toolCalls: 300 },
  T4: { tokens: 1_200_000, usd: 25, wallClockSec: 7200, toolCalls: 300 },
};

/** Read-only roles get at most 120 tool calls (planning.tier_budget). */
export const READ_ONLY_ROLES: ReadonlySet<AgentRole> = new Set(['architect', 'security', 'reviewer', 'verifier', 'planner', 'product', 'ba', 'designer', 'database', 'monitoring', 'compliance', 'test_planner', 'estimator', 'supervisor']);

export function tierBudget(tier: RiskTier, role?: AgentRole): TierBudget {
  const b = TIER_BUDGET[tier];
  return { ...b, toolCalls: role && READ_ONLY_ROLES.has(role) ? Math.min(b.toolCalls, 120) : b.toolCalls };
}

export type BudgetDim = keyof TierBudget;
export const BUDGET_DIMS: readonly BudgetDim[] = ['tokens', 'usd', 'wallClockSec', 'toolCalls'];

/** Dimensions where `proposed` exceeds the tier default (these need a human approver). */
export function aboveTierDefault(proposed: Partial<TierBudget>, def: TierBudget): BudgetDim[] {
  return BUDGET_DIMS.filter((d) => proposed[d] !== undefined && proposed[d]! > def[d]);
}
