/**
 * Agent organisation (docs/modules/agent-organization.md): the 8 teams of the hybrid multi-agent architecture.
 * Mirror of services/intelligence/ai/src/msn_ai/core/teams.py (the single source); test/teams.test.ts pins the table.
 * A team supervisor is the `supervisor` role parameterised by team; its plan task is `T-sup-<team>`.
 */
import type { AgentRole } from './contracts.js';

export const TEAMS = ['product', 'architecture', 'design', 'development', 'qa', 'security', 'devops', 'knowledge'] as const;
export type Team = (typeof TEAMS)[number];

/** role → team (orchestrator and supervisor belong to no team). */
export const ROLE_TEAM: Readonly<Partial<Record<AgentRole, Team>>> = Object.freeze({
  product: 'product', ba: 'product', planner: 'product', estimator: 'product',
  architect: 'architecture', database: 'architecture',
  designer: 'design',
  developer: 'development', frontend: 'development', backend: 'development', ai_engineer: 'development', integration: 'development',
  qa: 'qa', test_planner: 'qa', reviewer: 'qa', verifier: 'qa',
  security: 'security', compliance: 'security',
  devops: 'devops', release: 'devops', monitoring: 'devops',
  docs: 'knowledge',
});

export const SUPERVISOR_PREFIX = 'T-sup-';

export function teamOf(role: string): Team | undefined {
  return (ROLE_TEAM as Record<string, Team | undefined>)[role];
}

/** `T-sup-development` → 'development'; undefined for any other task id. */
export function supervisedTeam(taskId: string): Team | undefined {
  if (!taskId.startsWith(SUPERVISOR_PREFIX)) return undefined;
  const t = taskId.slice(SUPERVISOR_PREFIX.length);
  return (TEAMS as readonly string[]).includes(t) ? (t as Team) : undefined;
}
