import { describe, expect, it } from 'vitest';
import { ROLE_LABELS, groupByTeam, teamOf } from '../lib/agents';

describe('team grouping', () => {
  it('maps roles and supervisor tasks to teams', () => {
    expect(teamOf('frontend')).toBe('development');
    expect(teamOf('supervisor', 'T-sup-qa')).toBe('qa');
    expect(teamOf('supervisor', 'T-sup-nope')).toBeNull();
    expect(teamOf('compliance')).toBe('security');
    expect(teamOf(null)).toBeNull();
    expect(ROLE_LABELS.supervisor).toBe('Team Supervisor');
  });

  it('groups plan tasks by team in team order, supervisor last, unknown as Other', () => {
    const tasks = [
      { nodeId: 'T-sup-development', role: 'supervisor' }, { nodeId: 'T-01-be', role: 'backend' }, { nodeId: 'T-verify', role: 'verifier' },
      { nodeId: 'T-contract', role: 'architect' }, { nodeId: 'T-01-fe', role: 'frontend' }, { nodeId: 'T-x', role: null },
      { nodeId: 'T-test-plan', role: 'test_planner' },
    ];
    const g = groupByTeam(tasks);
    expect(g.map((x) => x.label)).toEqual(['Architecture', 'Development', 'QA', 'Other']);
    expect(g[1]!.tasks.map((t) => t.nodeId)).toEqual(['T-01-be', 'T-01-fe', 'T-sup-development']);
    expect(g[2]!.tasks.map((t) => t.nodeId)).toEqual(['T-verify', 'T-test-plan']);
  });
});
