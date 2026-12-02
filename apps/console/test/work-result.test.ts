import { describe, expect, it } from 'vitest';
import { isWorkItemResult, patchHref, prGateLines, type PrGate } from '../app/work/[id]/result-shared';

describe('work item result (Result section / patch download)', () => {
  it('recognises the work-item result change set, not per-task ones', () => {
    expect(isWorkItemResult({ sourceRef: 'wi:WI-1', taskId: null }, 'WI-1')).toBe(true);
    expect(isWorkItemResult({ sourceRef: 'work_item:WI-1', taskId: null }, 'WI-1')).toBe(true);
    expect(isWorkItemResult({ sourceRef: 'task:T-1', taskId: 'T-1' }, 'WI-1')).toBe(false);
    expect(isWorkItemResult({ sourceRef: 'wi:WI-2', taskId: null }, 'WI-1')).toBe(false);
    expect(isWorkItemResult({ sourceRef: 'wi:WI-1', taskId: 'T-1' }, 'WI-1')).toBe(false);
  });

  it('builds an encoded download link', () => {
    expect(patchHref('WI 1')).toBe('/work/WI%201/result');
    expect(patchHref('WI-1', 'cs/1')).toBe('/work/WI-1/result?changeSet=cs%2F1');
  });
});

describe('result pull request gate lines (approvals, CI, merge)', () => {
  const pr = (over: Partial<PrGate> = {}): PrGate => ({
    applicable: true, number: 7, url: 'https://github.com/acme/app/pull/7', state: 'open', headSha: 'a'.repeat(40),
    approvals: { status: 'missing', required: 2, count: 1, approvers: ['ann'], staleApprovers: ['bob'], changesRequestedBy: [] },
    ci: { status: 'pending', checks: [{ name: 'build', state: 'pending' }, { name: 'lint', state: 'passed' }] }, ...over,
  });
  it('no result PR ⇒ nothing to show', () => {
    expect(prGateLines(null)).toEqual([]);
    expect(prGateLines({ ...pr(), applicable: false })).toEqual([]);
  });
  it('waiting for approvals and CI', () => {
    expect(prGateLines(pr())).toEqual([
      { label: 'Approvals', text: '1 of 2 required (ann), waiting for 1 more on the current head; bob approved an older head', tone: 'warn' },
      { label: 'CI', text: 'running: build', tone: 'warn' },
      { label: 'Merge', text: 'not merged yet: merged after the release approval once approvals and CI pass', tone: 'muted' },
    ]);
  });
  it('merged, failed CI, changes requested', () => {
    const merged = prGateLines(pr({ approvals: { status: 'satisfied', required: 2, count: 2, approvers: ['ann', 'cid'], staleApprovers: [], changesRequestedBy: [] }, ci: { status: 'passed', checks: [{ name: 'build', state: 'passed' }] }, merged: { sha: 'm'.repeat(40), at: 'x', method: 'squash' } }));
    expect(merged.map((l) => l.tone)).toEqual(['ok', 'ok', 'ok']);
    expect(merged[2]!.text).toBe('merged (squash) as mmmmmmmmmmmm');
    expect(prGateLines(pr({ ci: { status: 'failed', checks: [{ name: 'e2e', state: 'failed' }] } }))[1]).toEqual({ label: 'CI', text: 'failed: e2e', tone: 'bad' });
    expect(prGateLines(pr({ approvals: { status: 'changes_requested', required: 2, count: 0, approvers: [], staleApprovers: [], changesRequestedBy: ['dan'] } }))[0]).toMatchObject({ text: 'changes requested by dan', tone: 'bad' });
  });
});
