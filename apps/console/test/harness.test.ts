import { describe, expect, it } from 'vitest';
import {
  actionStates, canOperate, formatDim, formatMs, isStructural, liveSummary, mergeLive, meter, parseLimits, phaseIndex, phaseLabel, previewBudget, stateBadge, statesFor,
  stepPhases, stepStats, verdictTone, type HarnessLiveEvent, type HarnessOperator,
} from '../lib/harness';
import { runnerIssues, sessionStateText, spendShare } from '../lib/harness';
import { NAV } from '../lib/nav';
import { statusTone } from '../lib/status';

const op = (over: Partial<HarnessOperator> = {}): HarnessOperator => ({
  terminal: false, canSteer: true, canPause: true, canCancel: true, canResume: false, resumeBlockedReason: 'session is running', canRequestResume: false, latestCheckpointId: 'cp_2',
  pendingResumeRequest: null, ...over,
});
const ev = (cursor: number, type = 'turn.started', data: Record<string, unknown> = {}): HarnessLiveEvent => ({ cursor, seq: cursor, sessionId: 's', type, data, at: '2026-12-01T10:00:00.000Z' });

describe('navigation', () => {
  it('replaces the Harness & Models preview with /harness (no preview badge)', () => {
    const links = NAV.flatMap((g) => g.links);
    expect(links.find((l) => l.href === '/harness')).toEqual({ href: '/harness', label: 'Harness', icon: 'aiops' });
    expect(links.find((l) => l.href === '/ai-ops')).toBeUndefined();
  });
});

describe('RBAC hints', () => {
  it('only lead / admin operate', () => {
    expect(canOperate({ roles: ['lead'] })).toBe(true);
    expect(canOperate({ roles: ['admin'] })).toBe(true);
    expect(canOperate({ roles: ['member', 'approver'] })).toBe(false);
    expect(canOperate(null)).toBe(false);
  });
  it('disables every control without the role, with a reason', () => {
    const s = actionStates(op(), false);
    expect(Object.values(s).every((x) => !x.enabled && x.reason === 'requires the lead or admin role')).toBe(true);
  });
  it('follows the platform operator state for a running session', () => {
    const s = actionStates(op(), true);
    expect(s.pause.enabled && s.steer.enabled && s.cancel.enabled).toBe(true);
    expect(s.resume).toEqual({ enabled: false, reason: 'session is running' });
    expect(s.resume_request.enabled).toBe(false);
  });
  it('paused session: resume request available unless one is pending; terminal disables all', () => {
    const paused = op({ canPause: false, canRequestResume: true, canResume: false, resumeBlockedReason: 'no live lease' });
    expect(actionStates(paused, true).resume_request.enabled).toBe(true);
    expect(actionStates(paused, true).pause.reason).toBe('the session is already paused');
    const pending = actionStates({ ...paused, pendingResumeRequest: { requestId: 'rr' } as never }, true);
    expect(pending.resume_request).toEqual({ enabled: false, reason: 'a resume request is already pending' });
    const done = actionStates(op({ terminal: true, canSteer: false, canPause: false, canCancel: false }), true);
    expect(done.cancel).toEqual({ enabled: false, reason: 'the session has ended' });
  });
});

describe('loop phases and states', () => {
  it('orders the six phases and labels idle/done', () => {
    expect(phaseIndex('observe')).toBe(0);
    expect(phaseIndex('recover')).toBe(5);
    expect(phaseIndex('done')).toBe(-1);
    expect(phaseLabel('idle')).toMatch(/Idle/);
    expect(stepPhases({ events: [{ phase: 'verify' }, { phase: 'reason' }] as never, toolCalls: [{}] as never })).toEqual(['reason', 'act', 'verify']);
  });
  it('never renders ready_for_verification as success (gates decide)', () => {
    expect(statusTone(stateBadge('ready_for_verification'))).toBe('info');
    expect(statusTone(stateBadge('refused'))).toBe('bad');
    expect(statusTone(stateBadge('pausing'))).toBe('warn');
    expect(statesFor('waiting')).toEqual(['paused', 'escalated']);
    expect(statesFor('all')).toBeUndefined();
  });
  it('counts tool call outcomes per step', () => {
    expect(stepStats({ toolCalls: [{ status: 'ok', sideEffect: true }, { status: 'denied', sideEffect: false }, { status: 'pending', sideEffect: false }] as never }))
      .toEqual({ calls: 3, denied: 1, errors: 0, pending: 1, sideEffects: 1 });
    expect(verdictTone('transform')).toBe('info');
    expect(verdictTone('abstain')).toBe('muted');
  });
});

describe('budget meters', () => {
  it('formats dimensions and tones by status', () => {
    expect(meter({ name: 'usd', used: 6.4, limit: 8, pct: 80, status: 'ask' })).toMatchObject({ label: 'Cost (USD)', used: '$6.40', limit: '$8.00', pct: 80, tone: 'warn' });
    expect(meter({ name: 'tokens', used: 500, limit: 0, pct: 0, status: 'unlimited' })).toMatchObject({ limit: 'unlimited', tone: 'muted', barPct: 0 });
    expect(meter({ name: 'steps', used: 70, limit: 60, pct: 116, status: 'exhausted' })).toMatchObject({ barPct: 100, tone: 'bad' });
    expect(formatDim('wall_clock_sec', 3725)).toBe('1h 2m');
    expect(formatDim('wall_clock_sec', 75)).toBe('1m 15s');
    expect(formatMs(1500)).toBe('1.5s');
  });
});

describe('live events', () => {
  it('merges by cursor without duplicates and bounds the buffer', () => {
    const a = mergeLive([], [ev(1), ev(2)]);
    expect(mergeLive(a, [ev(2), ev(3)]).map((e) => e.cursor)).toEqual([1, 2, 3]);
    expect(mergeLive(a, [ev(3), ev(4), ev(5)], 3).map((e) => e.cursor)).toEqual([3, 4, 5]);
  });
  it('flags structural events and summarises them as text', () => {
    expect(isStructural('checkpoint.created')).toBe(true);
    expect(isStructural('state')).toBe(true);
    expect(isStructural('executor.text')).toBe(false);
    expect(liveSummary(ev(1, 'turn.started', { turn: 0 }))).toBe('turn 1 started');
    expect(liveSummary(ev(1, 'harness.outcome', { outcome: 'OUTCOME_PAUSED', reason: 'ask' }))).toBe('paused: ask');
    expect(liveSummary(ev(1, 'executor.tool_call_request', { capability: 'fs.write', call_id: 'w1' }))).toBe('fs.write w1');
  });
});

describe('budget preview (mirrors the platform approval rule)', () => {
  const def = { tokens: 400_000, usd: 8, wallClockSec: 3600, toolCalls: 200 };
  it('above the tier default needs an approver; lowering applies directly', () => {
    expect(previewBudget({ usd: 12 }, { usd: 8 }, def)).toMatchObject({ needsApproval: true, aboveDefault: ['usd'], invalid: null });
    expect(previewBudget({ usd: 4 }, { usd: 8 }, def)).toMatchObject({ needsApproval: false, lowered: ['usd'], invalid: null });
    expect(previewBudget({ tokens: 400_000 }, {}, def)).toMatchObject({ needsApproval: false, changed: ['tokens'] });
    expect(previewBudget({}, {}, def).invalid).toBe('change at least one limit');
    expect(previewBudget({ toolCalls: -1 }, {}, def).invalid).toMatch(/≥ 0/);
  });
  it('parses form inputs (blank = keep, integers except USD)', () => {
    expect(parseLimits({ tokens: ' 1200.7 ', usd: '2.5', wallClockSec: '', toolCalls: undefined })).toEqual({ tokens: 1200, usd: 2.5 });
  });
});

describe('sessions list wording', () => {
  it('state text: handed to verification is not success', () => {
    expect(sessionStateText('ready_for_verification')).toEqual({ label: 'Handed to verification', tone: 'info' });
    expect(sessionStateText('refused').tone).toBe('bad');
    expect(sessionStateText('new_state')).toEqual({ label: 'new state', tone: 'warn' });
  });
  it('spend share uses the dimension closest to its limit', () => {
    expect(spendShare({ tokens: 500, usd: 0.9 }, { tokens: 1000, usd: 1 })).toEqual({ pct: 90, dim: 'usd' });
    expect(spendShare({ tokens: 900, usd: 0.1 }, { tokens: 1000, usd: 0 })).toEqual({ pct: 90, dim: 'tokens' });
    expect(spendShare({ tokens: 1, usd: 1 }, { tokens: 0, usd: 0 })).toBeNull();
    expect(spendShare(null, { tokens: 1, usd: 1 })).toBeNull();
  });
  it('runner issues: draining, unhealthy drivers, refused profiles, full with backlog', () => {
    const ok = { draining: false, drivers: [{ name: 'docker', healthy: true, detail: null }], profiles: [{ profileId: 'p', attestable: true }], freeSlots: 2, backlog: 0 };
    expect(runnerIssues(ok as never)).toEqual([]);
    const bad = { draining: true, drivers: [{ name: 'gvisor', healthy: false, detail: 'runsc missing' }], profiles: [{ profileId: 'net', attestable: false }], freeSlots: 0, backlog: 3 };
    expect(runnerIssues(bad as never)).toHaveLength(4);
  });
});
