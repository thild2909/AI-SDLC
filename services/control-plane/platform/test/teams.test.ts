/** Team registry mirror (src/common/teams.ts) — pinned against services/intelligence/ai/src/msn_ai/core/teams.py. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AgentRole } from '../src/common/contracts.js';
import { ROLE_TEAM, SUPERVISOR_PREFIX, TEAMS, supervisedTeam, teamOf } from '../src/common/teams.js';

const PY = fileURLToPath(new URL('../../../intelligence/ai/src/msn_ai/core/teams.py', import.meta.url));

describe('team registry', () => {
  it('has the 8 teams and maps every role except orchestrator/supervisor', () => {
    expect(TEAMS).toEqual(['product', 'architecture', 'design', 'development', 'qa', 'security', 'devops', 'knowledge']);
    const unmapped = AgentRole.options.filter((r) => !teamOf(r));
    expect(unmapped.sort()).toEqual(['orchestrator', 'supervisor']);
    expect(teamOf('backend')).toBe('development');
    expect(teamOf('compliance')).toBe('security');
    expect(teamOf('test_planner')).toBe('qa');
    expect(teamOf('nope')).toBeUndefined();
  });

  it('matches the Python source of truth', () => {
    const src = readFileSync(PY, 'utf8');
    const py: Record<string, string> = {};
    for (const m of src.matchAll(/AgentRole\.([A-Z_]+): Team\.([A-Z_]+)/g)) py[m[1]!.toLowerCase()] = m[2]!.toLowerCase();
    expect(py).toEqual({ ...ROLE_TEAM });
  });

  it('parses supervisor task ids', () => {
    expect(SUPERVISOR_PREFIX).toBe('T-sup-');
    expect(supervisedTeam('T-sup-development')).toBe('development');
    expect(supervisedTeam('T-sup-unknown')).toBeUndefined();
    expect(supervisedTeam('T-01-be')).toBeUndefined();
  });
});
