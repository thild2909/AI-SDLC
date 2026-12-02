import { describe, expect, it } from 'vitest';
import { WORK_STATUSES, actorLabel, agentsWorking, stageOwner } from '../lib/work';
import { shortKey, statusLook } from '../components/issues/icons';

describe('stage owners', () => {
  it('names an owner for every lifecycle stage', () => {
    for (const s of WORK_STATUSES) expect(stageOwner(s).label).toBeTruthy();
  });
  it('human gates are held by a person, build stages by an agent, finished items by nobody', () => {
    expect(stageOwner('clarifying').kind).toBe('person');
    expect(stageOwner('awaiting_approval').kind).toBe('person');
    expect(agentsWorking('in_progress')).toBe(true);
    expect(agentsWorking('done')).toBe(false);
    expect(stageOwner('cancelled').kind).toBe('none');
  });
});

describe('actorLabel', () => {
  it('reads people, agents and services', () => {
    expect(actorLabel('user:alice')).toEqual({ label: 'alice', kind: 'person' });
    expect(actorLabel('agent:qa', { qa: 'QA Agent' })).toEqual({ label: 'QA Agent', kind: 'agent' });
    expect(actorLabel('agent:test_planner').label).toBe('Test planner Agent');
    expect(actorLabel('service:orchestrator')).toEqual({ label: 'Orchestrator', kind: 'system' });
    expect(actorLabel('autopilot:alice').label).toBe('Autopilot');
  });
});

describe('issue glyphs', () => {
  it('short keys are stable and prefixed', () => {
    expect(shortKey('wi_01m8vbqtrr20n1fkyfraqgwpcp')).toBe('WI-WPCP');
  });
  it('every work status has a glyph, and done is never drawn like a failure', () => {
    for (const s of WORK_STATUSES) expect(statusLook(s).label).toBeTruthy();
    expect(statusLook('done').shape.kind).toBe('done');
    expect(statusLook('failed', 'task').shape.kind).toBe('cross');
  });
});
