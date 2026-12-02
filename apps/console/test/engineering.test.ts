import { describe, expect, it } from 'vitest';
import { SDLC_STEPS } from '../lib/deliverables';
import { ENGINEERING_STEPS, currentSteps, recordsHref, resolveStepState, stepBySlug, stepState } from '../lib/engineering';
import { NAV, activeLink } from '../lib/nav';
import { PIPELINE } from '../lib/work';

describe('Engineering SDLC catalog', () => {
  it('has 8 ordered steps with unique slugs; steps 1–7 list exactly the platform deliverable catalog', () => {
    expect(ENGINEERING_STEPS.map((s) => s.step)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(new Set(ENGINEERING_STEPS.map((s) => s.slug)).size).toBe(8);
    for (const c of SDLC_STEPS) expect(stepBySlug(ENGINEERING_STEPS[c.step - 1]!.slug)!.deliverables.map((d) => d.kind)).toEqual([...c.kinds]);
    expect(ENGINEERING_STEPS[7]!.deliverables.map((d) => d.kind)).toEqual(['monitoring_dashboard', 'incident_reports', 'root_cause_analysis', 'improvement_backlog']);
  });
  it('every step has a human gate in its workflow', () => {
    for (const s of ENGINEERING_STEPS) expect(s.workflow.some((w) => w.by === 'human')).toBe(true);
  });
});

describe('step state from the work item status', () => {
  it('maps every pipeline status to at least one current step', () => {
    for (const s of PIPELINE) expect(currentSteps(s).length).toBeGreaterThan(0);
  });
  it('earlier steps are done, later pending, gates waiting', () => {
    expect(stepState('in_progress', 4)).toBe('done');
    expect(stepState('in_progress', 5)).toBe('current');
    expect(stepState('in_progress', 6)).toBe('pending');
    expect(stepState('clarifying', 1)).toBe('waiting');
    expect(stepState('awaiting_approval', 7)).toBe('waiting');
    expect(stepState('planned', 3)).toBe('current');
    expect(stepState('planned', 4)).toBe('current');
    expect(stepState('done', 7)).toBe('done');
    expect(stepState('done', 8)).toBe('current');
    expect(stepState('rolled_back', 7)).toBe('stopped');
    expect(stepState('cancelled', 1)).toBe('stopped');
  });
  it('links a step to its records', () => {
    expect(recordsHref('wi_1', ENGINEERING_STEPS[2]!, 'database_erd')).toBe('/work/wi_1/deliverables?kind=database_erd');
    expect(recordsHref('wi_1', ENGINEERING_STEPS[7]!)).toBe('/monitoring');
    expect(recordsHref('wi_1', ENGINEERING_STEPS[7]!, undefined, 'p 1')).toBe('/monitoring?projectId=p%201');
  });
});

describe('Engineering navigation', () => {
  const eng = NAV.find((g) => g.id === 'eng')!.links;
  it('lists the overview and the 8 steps', () => {
    expect(eng.filter((l) => l.href.startsWith('/engineering')).length).toBe(9);
  });
  it('highlights the owning step on its tool pages, the most specific link otherwise', () => {
    expect(activeLink('/reviews/abc', eng)).toBe('/engineering/development');
    expect(activeLink('/monitoring', eng)).toBe('/engineering/monitoring');
    expect(activeLink('/engineering/testing', eng)).toBe('/engineering/testing');
    expect(activeLink('/engineering', eng)).toBe('/engineering');
    expect(activeLink('/settings', eng)).toBeNull();
  });
});

describe('resolveStepState (platform facts over the status mapping)', () => {
  const steps = (m: Record<number, string>) => new Map(Object.entries(m).map(([k, v]) => [Number(k), { state: v }]));
  it('in_progress while the architect still designs: step 3 is current, not done', () => {
    const f = { steps: steps({ 3: 'in_progress', 4: 'done', 5: 'in_progress' }) };
    expect(resolveStepState('in_progress', 3, f)).toBe('current');
    expect(resolveStepState('in_progress', 4, f)).toBe('done');
    expect(stepState('in_progress', 3)).toBe('done'); // what the status alone would say
  });
  it('an open Inbox item makes the worked step wait on a person (plan / design approval, escalation)', () => {
    expect(resolveStepState('specified', 2, { waiting: true })).toBe('waiting');
    expect(resolveStepState('in_progress', 3, { steps: steps({ 3: 'in_progress', 5: 'in_progress' }), waiting: true })).toBe('waiting');
    expect(resolveStepState('in_progress', 5, { steps: steps({ 3: 'in_progress', 5: 'in_progress' }), waiting: true })).toBe('current');
    expect(resolveStepState('in_progress', 2, { steps: steps({ 2: 'done' }), waiting: true })).toBe('done');
  });
  it('without platform facts it falls back to the status; stopped and step 8 stay status-based', () => {
    expect(resolveStepState('verifying', 6)).toBe('current');
    expect(resolveStepState('cancelled', 3, { steps: steps({ 3: 'in_progress' }) })).toBe('stopped');
    expect(resolveStepState('done', 8)).toBe('current');
  });
});
