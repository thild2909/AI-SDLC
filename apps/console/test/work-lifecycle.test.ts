import { describe, expect, it } from 'vitest';
import { CLOSED, HUMAN_GATES, PHASES, PIPELINE, WORK_STATUSES, isInFlight, notableRisk, nowState, pipelineCounts, pipelineIndex, projectActivity } from '../lib/work';

describe('work lifecycle model', () => {
  it('phases cover the main path exactly once, in order', () => {
    expect(PHASES.flatMap((p) => p.stages)).toEqual([...PIPELINE]);
  });
  it('matches the platform status enum (13 statuses)', () => {
    expect([...WORK_STATUSES].sort()).toEqual(['awaiting_approval', 'cancelled', 'clarifying', 'discovery', 'done', 'in_progress', 'intake', 'planned', 'rejected', 'releasing', 'rolled_back', 'specified', 'verifying']);
  });
  it('human gates are on the main path', () => {
    for (const g of HUMAN_GATES) expect(pipelineIndex(g)).not.toBeNull();
  });
  it('positions and in-flight', () => {
    expect(pipelineIndex('intake')).toBe(0);
    expect(pipelineIndex('done')).toBe(PIPELINE.length - 1);
    expect(pipelineIndex('cancelled')).toBeNull();
    expect(isInFlight('verifying')).toBe(true);
    expect(isInFlight('done')).toBe(false);
    for (const c of CLOSED) expect(isInFlight(c)).toBe(false);
  });
  it('counts per stage, in flight and waiting on people', () => {
    const c = pipelineCounts([{ status: 'clarifying' }, { status: 'clarifying' }, { status: 'awaiting_approval' }, { status: 'in_progress' }, { status: 'done' }, { status: 'cancelled' }, { status: 'bogus' }], true);
    expect(c.byStatus.clarifying).toBe(2);
    expect(c.byStatus.cancelled).toBe(1);
    expect(c.inFlight).toBe(4);
    expect(c.waitingOnPeople).toBe(3);
    expect(c.total).toBe(7);
    expect(c.partial).toBe(true);
  });
  it('only T2+ is notable risk', () => {
    expect(['T0', 'T1', 'T2', 'T3', 'T4', null].map(notableRisk)).toEqual([false, false, true, true, true, false]);
  });
});

describe('nowState (work item "now" line)', () => {
  const base = { waitingOnPeople: 0, openQuestions: 0, blockingQuestions: 0, tasks: [] as { status: string }[] };
  it('done and closed', () => {
    expect(nowState({ ...base, status: 'done' })).toMatchObject({ tone: 'done', headline: 'Shipped.' });
    expect(nowState({ ...base, status: 'cancelled', lastReason: 'duplicate' })).toEqual({ tone: 'stopped', headline: 'Cancelled.', detail: 'duplicate' });
  });
  it('people first: inbox items, escalated tasks, then blocking questions', () => {
    expect(nowState({ ...base, status: 'clarifying', waitingOnPeople: 2 })).toMatchObject({ tone: 'person', headline: 'Waiting on a person (2 decisions).' });
    expect(nowState({ ...base, status: 'in_progress', tasks: [{ status: 'escalated' }, { status: 'running' }] }).tone).toBe('person');
    expect(nowState({ ...base, status: 'clarifying', openQuestions: 3, blockingQuestions: 1 }).headline).toBe('1 blocking question to answer.');
  });
  it('agents working, with task progress', () => {
    expect(nowState({ ...base, status: 'in_progress', tasks: [{ status: 'completed' }, { status: 'running' }, { status: 'pending' }] }).headline).toBe('Agents are working: 1 of 3 tasks done.');
    expect(nowState({ ...base, status: 'discovery', openQuestions: 1 })).toEqual({ tone: 'agents', headline: 'Discovery: the agents have it.', detail: '1 optional question open.' });
  });
});

describe('projectActivity', () => {
  it('groups in flight, waiting on people, done and last update per project', () => {
    const m = projectActivity([
      { projectId: 'a', status: 'clarifying', updatedAt: '2026-11-01T00:00:00.000Z' },
      { projectId: 'a', status: 'in_progress', updatedAt: '2026-11-03T00:00:00.000Z' },
      { projectId: 'a', status: 'done', updatedAt: '2026-11-02T00:00:00.000Z' },
      { projectId: 'b', status: 'cancelled', updatedAt: '2026-10-01T00:00:00.000Z' },
    ]);
    expect(m.get('a')).toEqual({ inFlight: 2, waitingOnPeople: 1, done: 1, lastUpdated: '2026-11-03T00:00:00.000Z' });
    expect(m.get('b')).toEqual({ inFlight: 0, waitingOnPeople: 0, done: 0, lastUpdated: '2026-10-01T00:00:00.000Z' });
    expect(m.get('c')).toBeUndefined();
  });
});
