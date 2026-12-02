/** Display names of the LLM agent roles (agents/roles/<role>.json; the orchestrator is not an LLM agent). */
export const ROLE_LABELS = {
  product: 'Product Agent', ba: 'Business Analyst Agent', architect: 'Architect Agent', planner: 'Planner Agent',
  developer: 'Developer Agent', qa: 'QA Agent', security: 'Security Agent', devops: 'DevOps Agent',
  reviewer: 'Review Agent', verifier: 'Verifier Agent', docs: 'Documentation Agent', release: 'Release Agent', designer: 'UI/UX Designer Agent',
  database: 'Database Agent', frontend: 'Frontend Agent', backend: 'Backend Agent', monitoring: 'Monitoring Agent',
  ai_engineer: 'AI Engineer Agent', integration: 'Integration Agent', compliance: 'Compliance Agent',
  test_planner: 'Test Planner Agent', estimator: 'Estimator Agent', supervisor: 'Team Supervisor',
} as const;
export type RoleId = keyof typeof ROLE_LABELS;

// ---------------------------------------------------------------- teams (docs/modules/agent-organization.md)
/** Mirror of services/intelligence/ai/src/msn_ai/core/teams.py (platform src/common/teams.ts pins the same table). */
export const TEAMS = ['product', 'architecture', 'design', 'development', 'qa', 'security', 'devops', 'knowledge'] as const;
export type TeamId = (typeof TEAMS)[number];
export const TEAM_LABELS: Record<TeamId, string> = {
  product: 'Product', architecture: 'Architecture', design: 'Design', development: 'Development', qa: 'QA',
  security: 'Security', devops: 'DevOps', knowledge: 'Knowledge',
};
const ROLE_TEAM: Partial<Record<string, TeamId>> = {
  product: 'product', ba: 'product', planner: 'product', estimator: 'product',
  architect: 'architecture', database: 'architecture',
  designer: 'design',
  developer: 'development', frontend: 'development', backend: 'development', ai_engineer: 'development', integration: 'development',
  qa: 'qa', test_planner: 'qa', reviewer: 'qa', verifier: 'qa',
  security: 'security', compliance: 'security',
  devops: 'devops', release: 'devops', monitoring: 'devops',
  docs: 'knowledge',
};
export const SUPERVISOR_PREFIX = 'T-sup-';

/** Team of a plan task: a supervisor task `T-sup-<team>` belongs to its team, any other task to its role's team. */
export function teamOf(role: string | null | undefined, nodeId?: string | null): TeamId | null {
  if (nodeId && nodeId.startsWith(SUPERVISOR_PREFIX)) {
    const t = nodeId.slice(SUPERVISOR_PREFIX.length);
    if ((TEAMS as readonly string[]).includes(t)) return t as TeamId;
  }
  return (role && ROLE_TEAM[role]) || null;
}

export interface TeamGroup<T> { team: TeamId | null; label: string; tasks: T[] }

/** Groups tasks by team in TEAMS order (unknown roles last, as 'Other'); task order inside a group is kept, the team's
 * supervisor task last. */
export function groupByTeam<T extends { role?: string | null; nodeId?: string | null }>(tasks: readonly T[]): TeamGroup<T>[] {
  const by = new Map<TeamId | null, T[]>();
  for (const t of tasks) {
    const k = teamOf(t.role, t.nodeId);
    by.set(k, [...(by.get(k) ?? []), t]);
  }
  const isSup = (t: T) => !!t.nodeId?.startsWith(SUPERVISOR_PREFIX);
  const order: (TeamId | null)[] = [...TEAMS, null];
  return order.filter((k) => by.has(k)).map((k) => {
    const ts = by.get(k)!;
    return { team: k, label: k ? TEAM_LABELS[k] : 'Other', tasks: [...ts.filter((t) => !isSup(t)), ...ts.filter(isSup)] };
  });
}

/** Anchor id of a skill on /agents/skills (`playbook/x` → `skill-playbook-x`). */
export const skillAnchor = (skillId: string) => `skill-${skillId.replace(/\//g, '-')}`;
