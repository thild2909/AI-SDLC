/** Display names of the LLM agent roles (agents/roles/<role>.json; the orchestrator is not an LLM agent). */
export const ROLE_LABELS = {
  product: 'Product Agent', ba: 'Business Analyst Agent', architect: 'Architect Agent', planner: 'Planner Agent',
  developer: 'Developer Agent', qa: 'QA Agent', security: 'Security Agent', devops: 'DevOps Agent',
  reviewer: 'Review Agent', verifier: 'Verifier Agent', docs: 'Documentation Agent', release: 'Release Agent',
} as const;
export type RoleId = keyof typeof ROLE_LABELS;

/** Anchor id of a skill on /agents/skills (`playbook/x` → `skill-playbook-x`). */
export const skillAnchor = (skillId: string) => `skill-${skillId.replace(/\//g, '-')}`;
