/** Project runs ("Human as Requester"): phase rail, status tones, board columns, decision labels, form parsing, delivery reader. */
import { describe, expect, it } from 'vitest';
import {
  BOARD_COLUMNS, PHASES, boardColumns, decisionClassLabel, decisionCounts, inboxItemHref, isActiveRun, outcomeLabel, outcomeTone, parseBudget, phaseIndex, phaseLabel,
  readDelivery, requestProblem, runHref, runSignature, runStatusTone, subtypeLabel, suggestTitle, timelineSteps,
} from '../lib/project-run';

describe('phases', () => {
  it('orders the workflow phases and labels them (unknown phases are humanized)', () => {
    expect(PHASES[0]).toBe('intake');
    expect(PHASES[PHASES.length - 1]).toBe('delivered');
    expect(phaseIndex('prd')).toBeLessThan(phaseIndex('decomposing'));
    expect(phaseIndex('nope')).toBe(-1);
    expect(phaseLabel('awaiting_prd_confirmation')).toBe('Waiting for PRD confirmation');
    expect(phaseLabel('some_new_phase')).toBe('Some new phase');
    expect(phaseLabel(null)).toBe('-');
  });

  it('timeline: earlier phases done, current running / waiting, later pending; notes from the timeline', () => {
    const tl = [{ phase: 'intake', at: '2026-12-01T00:00:00Z' }, { phase: 'prd', at: '2026-12-01T01:00:00Z', note: 'PRD v1' }];
    const s = timelineSteps(tl, 'prd', 'running');
    expect(s.find((x) => x.phase === 'intake')!.state).toBe('done');
    expect(s.find((x) => x.phase === 'discovery')!.state).toBe('done'); // skipped by the workflow, still behind us
    const prd = s.find((x) => x.phase === 'prd')!;
    expect(prd.state).toBe('current');
    expect(prd.note).toBe('PRD v1');
    expect(s.find((x) => x.phase === 'delivering')!.state).toBe('pending');
    expect(timelineSteps(tl, 'awaiting_prd_confirmation', 'waiting_user').find((x) => x.phase === 'awaiting_prd_confirmation')!.state).toBe('waiting');
    expect(timelineSteps(tl, 'delivered', 'done').every((x) => x.state === 'done')).toBe(true);
  });

  it('timeline: a failed / cancelled run marks the furthest phase reached as failed', () => {
    const tl = [{ phase: 'intake', at: 'a' }, { phase: 'delivering', at: 'b' }, { phase: 'cancelled', at: 'c' }];
    const s = timelineSteps(tl, 'cancelled', 'cancelled');
    expect(s.find((x) => x.phase === 'delivering')!.state).toBe('failed');
    expect(s.find((x) => x.phase === 'estimating')!.state).toBe('done');
    expect(s.find((x) => x.phase === 'releasing')!.state).toBe('pending');
  });
});

describe('run status', () => {
  it('active statuses and tones (unknown is never success)', () => {
    expect(isActiveRun('starting')).toBe(true);
    expect(isActiveRun('waiting_user')).toBe(true);
    expect(isActiveRun('done')).toBe(false);
    expect(runStatusTone('done')).toBe('ok');
    expect(runStatusTone('running')).toBe('info');
    expect(runStatusTone('waiting_user')).toBe('warn');
    expect(runStatusTone('failed')).toBe('bad');
    expect(runStatusTone('cancelled')).toBe('muted');
    expect(runStatusTone('whatever')).toBe('warn');
  });
});

describe('board', () => {
  it('keeps the platform column order and appends unknown columns', () => {
    const cols = boardColumns({ done: [1], backlog: [2, 3], later: [4] });
    expect(cols.map((c) => c.column)).toEqual([...BOARD_COLUMNS, 'later']);
    expect(cols.find((c) => c.column === 'backlog')!.stories).toEqual([2, 3]);
    expect(cols.find((c) => c.column === 'review')!.stories).toEqual([]);
    expect(cols.find((c) => c.column === 'blocked')!.label).toBe('Blocked by dependencies');
    expect(boardColumns(null)).toHaveLength(BOARD_COLUMNS.length);
  });
});

describe('decisions', () => {
  it('labels classes, subtypes and outcomes; counts policy vs asked', () => {
    expect(decisionClassLabel('business_critical')).toBe('Business-critical');
    expect(subtypeLabel('production_release')).toBe('Production release');
    expect(subtypeLabel(null)).toBe('-');
    expect(outcomeLabel('asked_user')).toBe('Asked you');
    expect(outcomeTone('asked_user')).toBe('warn');
    expect(outcomeTone('auto_approved')).toBe('ok');
    expect(decisionCounts([
      { outcome: 'auto_approved', decisionClass: 'routine_technical' }, { outcome: 'asked_user', decisionClass: 'business_critical' }, { outcome: 'auto_answered', decisionClass: 'reversible_technical' },
    ])).toEqual({ total: 3, auto: 2, asked: 1, business: 1 });
  });
});

describe('request form', () => {
  it('validates the request length', () => {
    expect(requestProblem('short')).toMatch(/at least 10/);
    expect(requestProblem('Tôi muốn xây dựng một hệ thống CRM')).toBeNull();
    expect(requestProblem('x'.repeat(20_001))).toMatch(/too long/);
  });

  it('parses the optional budget with the platform bounds', () => {
    expect(parseBudget({})).toEqual({ errors: [] });
    expect(parseBudget({ maxUsd: ' 200 ', maxTokens: '1,000,000', deadlineHours: '72', wipLimit: '3', maxReworkPerStory: '0', includeShould: true }))
      .toEqual({ budget: { maxUsd: 200, maxTokens: 1_000_000, deadlineHours: 72, wipLimit: 3, maxReworkPerStory: 0 }, errors: [] });
    expect(parseBudget({ includeShould: false }).budget).toEqual({ includeShould: false });
    const bad = parseBudget({ maxUsd: '0', wipLimit: '21', maxTokens: '1.5', deadlineHours: 'abc', maxReworkPerStory: '11' });
    expect(bad.errors).toHaveLength(5);
    expect(bad.budget).toBeUndefined();
  });

  it('suggests a title from the first sentence', () => {
    expect(suggestTitle('Build a CRM. It should track deals.')).toBe('Build a CRM.');
    expect(suggestTitle('line one\nline two')).toBe('line one');
    expect(suggestTitle('a'.repeat(100))).toHaveLength(80);
  });

  it('builds console hrefs', () => {
    expect(runHref('p 1')).toBe('/projects/p%201/run');
    expect(runHref('p1', 'run_1')).toBe('/projects/p1/run?runId=run_1');
    expect(inboxItemHref('ib/1')).toBe('/inbox?item=ib%2F1');
  });
});

describe('delivery package', () => {
  it('returns null for missing / malformed packages', () => {
    expect(readDelivery(null)).toBeNull();
    expect(readDelivery('x')).toBeNull();
    expect(readDelivery([])).toBeNull();
  });

  it('reads PRD, stories, release, usage, decisions and only console-relative links', () => {
    const d = readDelivery({
      summary: 'CRM delivered', generatedAt: '2026-12-02T00:00:00Z',
      prd: { goal: 'Manage customers', requirements: ['R1 contacts', { id: 'R2', text: 'pipeline' }], acceptance: [{ statement: 'Sales see revenue' }], nonGoals: [] },
      stories: [{ workItemId: 'wi_1', title: 'Contacts', level: 'story', priority: 'must', status: 'done' }, { title: 'no id' }],
      release: { status: 'submitted', releaseId: 'rel_1', environment: 'production' },
      acceptance: { passed: true, mustTotal: 2, mustDone: 2, storiesTotal: 3, storiesDelivered: 3, notes: [], uncovered: [] },
      usage: { tokens: 1234, usd: '1.5' }, decisions: { total: 4, autoDecided: 3, askedUser: 1 },
      links: { backlog: '/backlog/wi_0', run: '/projects/p/run', evil: 'https://evil.example', proto: '//evil.example', missing: '/backlog/null' },
    })!;
    expect(d.summary).toBe('CRM delivered');
    expect(d.prd!.requirements).toEqual(['R1 contacts', 'R2: pipeline']);
    expect(d.prd!.acceptance).toEqual(['Sales see revenue']);
    expect(d.stories).toEqual([{ workItemId: 'wi_1', title: 'Contacts', level: 'story', priority: 'must', status: 'done' }]);
    expect(d.release).toEqual({ status: 'submitted', version: null, reason: null, releaseId: 'rel_1', environment: 'production' });
    expect(d.acceptance!.passed).toBe(true);
    expect(d.usage).toEqual({ tokens: 1234, usd: 1.5 });
    expect(d.decisions).toEqual({ total: 4, autoDecided: 3, askedUser: 1 });
    expect(d.links).toEqual([{ label: 'Backlog', href: '/backlog/wi_0' }, { label: 'Project run', href: '/projects/p/run' }]);
  });
});

describe('auto-refresh signature', () => {
  const base = {
    run: { status: 'running', phase: 'delivering', updatedAt: 't1' }, stories: [{ workItemId: 's1', status: 'in_progress', orchestration: 'submitted' }],
    waitingForYou: [] as { itemId: string }[], decisions: [] as unknown[], delivery: null as unknown,
  };
  it('changes when the run, a story, a question, a decision or the delivery changes', () => {
    const s0 = runSignature(base);
    expect(runSignature({ ...base })).toBe(s0);
    expect(runSignature({ ...base, run: { ...base.run, phase: 'acceptance' } })).not.toBe(s0);
    expect(runSignature({ ...base, stories: [{ workItemId: 's1', status: 'done', orchestration: 'submitted' }] })).not.toBe(s0);
    expect(runSignature({ ...base, waitingForYou: [{ itemId: 'ib_1' }] })).not.toBe(s0);
    expect(runSignature({ ...base, decisions: [{}] })).not.toBe(s0);
    expect(runSignature({ ...base, delivery: {} })).not.toBe(s0);
  });
});
