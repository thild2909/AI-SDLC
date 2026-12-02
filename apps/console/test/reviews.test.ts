import { describe, expect, it } from 'vitest';
import { NAV } from '../lib/nav';
import {
  anchorKey, approvalSummary, detailTab, listFilters, matrixCell, orderFindings, principalLabel, securityRows, severityCounts, splitRows, threadsByAnchor, reviewState,
} from '../lib/reviews';
import { statusTone } from '../lib/status';

const L = (kind: 'context' | 'add' | 'del', text: string, oldLine: number | null, newLine: number | null) => ({ kind, text, oldLine, newLine });

describe('Code & Reviews navigation', () => {
  it('is a real module now (no preview badge)', () => {
    // Reached from Engineering step 5 (Development), which owns /reviews (lib/engineering.ts).
    const link = NAV.flatMap((g) => g.links).find((l) => l.href === '/reviews' || l.also?.includes('/reviews'));
    expect(link).toBeDefined();
    expect(link!.status).toBeUndefined();
  });
});

describe('list filters from the URL', () => {
  it('defaults to active; status / project / needs-my-review are parsed; unknown values ignored', () => {
    expect(listFilters({})).toMatchObject({ status: 'active', needsMyReview: false, input: { status: 'active' } });
    expect(listFilters({ status: 'approved', project: ' shop ', mine: '1' }).input).toEqual({ status: 'approved', projectId: 'shop', needsMyReview: true });
    expect(listFilters({ status: 'hacked' }).status).toBe('active');
    expect(detailTab({ tab: 'security' })).toBe('security');
    expect(detailTab({ tab: 'nope' })).toBe('diff');
  });
});

describe('side-by-side rows', () => {
  it('pairs a deletion run with the following addition run; context on both sides', () => {
    const rows = splitRows([L('context', 'a', 10, 10), L('del', 'b', 11, null), L('del', 'c', 12, null), L('add', 'B', null, 11), L('context', 'd', 13, 12), L('add', 'e', null, 13)]);
    expect(rows.map((r) => [r.left && `${r.left.kind}:${r.left.line}`, r.right && `${r.right.kind}:${r.right.line}`])).toEqual([
      ['context:10', 'context:10'], ['del:11', 'add:11'], ['del:12', null], ['context:13', 'context:12'], [null, 'add:13'],
    ]);
  });
});

describe('inline threads', () => {
  it('threads of the shown revision are inline by (file, side, line); others are outdated', () => {
    const t = (id: string, revision: number, line: number, side: 'old' | 'new' = 'new') => ({ threadId: id, filePath: 'a.ts', side, line, revision });
    const { inline, outdated } = threadsByAnchor([t('1', 2, 5), t('2', 2, 5), t('3', 1, 5), t('4', 2, 4, 'old')], 2);
    expect(inline.get(anchorKey('a.ts', 'new', 5))!.map((x) => x.threadId)).toEqual(['1', '2']);
    expect(inline.get(anchorKey('a.ts', 'old', 4))!.map((x) => x.threadId)).toEqual(['4']);
    expect(outdated.map((x) => x.threadId)).toEqual(['3']);
  });
});

describe('findings', () => {
  it('open first, then severity, then file/line; counts only open findings', () => {
    const f = (id: string, severity: string, status = 'open', filePath = 'a', line: number | null = 1) => ({ id, severity, status, filePath, line });
    const ordered = orderFindings([f('low', 'low'), f('crit-rejected', 'critical', 'rejected'), f('high-b', 'high', 'open', 'b'), f('high-a', 'high', 'open', 'a', 9), f('crit', 'critical')]);
    expect(ordered.map((x) => x.id)).toEqual(['crit', 'high-a', 'high-b', 'low', 'crit-rejected']);
    expect(severityCounts(ordered)).toEqual({ critical: 1, high: 2, medium: 0, low: 1, info: 0 });
  });
});

describe('security rows', () => {
  it('every required method has a row; a missing one is not_run (rendered as a warning, never success)', () => {
    const rows = securityRows([{ method: 'sast', result: 'passed' }, { method: 'secret_scan', result: 'failed' }]);
    expect(rows.map((r) => [r.method, r.gate, r.result])).toEqual([['secret_scan', 'G4', 'failed'], ['sca', 'G4', 'not_run'], ['sast', 'G4', 'passed'], ['docs_links', 'GD', 'not_run'], ['api_docs_sync', 'GD', 'not_run']]);
    expect(statusTone('not_run')).toBe('warn');
  });
});

describe('labels', () => {
  it('approval summary explains the rule (2-person rule for T3+)', () => {
    expect(approvalSummary({ state: 'pending', approvers: ['human:carl'], missing: 1, required: { approvals: 2, twoPerson: true, humanApproverRole: true } })).toBe('1/2 approvals · needs 2 distinct human approvers (2-person rule)');
    expect(approvalSummary({ state: 'approved', approvers: ['human:carl'], missing: 0, required: { approvals: 1, twoPerson: false, humanApproverRole: true } })).toBe('Approved by human:carl');
    expect(approvalSummary({ state: 'changes_requested', approvers: [], missing: 1, required: { approvals: 1, twoPerson: false, humanApproverRole: false } })).toMatch(/^Changes requested/);
  });
  it('principal refs and matrix cells', () => {
    expect(principalLabel('human:ann')).toBe('ann');
    expect(principalLabel('agent:reviewer')).toBe('reviewer (agent)');
    expect(principalLabel('github:octo')).toBe('octo (GitHub)');
    expect(matrixCell({ P2: ['ev_1', 'ev_2'], P1: [] }, 'P2')).toBe('2');
    expect(matrixCell({ P1: [] }, 'P1')).toBe('-');
  });
});

describe('reviewState (list wording)', () => {
  const req = (approvals: number, twoPerson = false, humanApproverRole = false) => ({ approvals, twoPerson, humanApproverRole });
  it('merged / closed / approved', () => {
    expect(reviewState({ status: 'merged', approval: { state: 'approved', approvers: ['human:ann'], required: req(1) } })).toEqual({ tone: 'ok', text: 'Merged', detail: 'Approved by ann' });
    expect(reviewState({ status: 'closed', approval: { state: 'pending', approvers: [], required: req(1) } }).text).toBe('Closed without merging');
    expect(reviewState({ status: 'approved', approval: { state: 'approved', approvers: ['human:ann', 'agent:reviewer'], required: req(1) } }).text).toBe('Approved by ann, reviewer (agent)');
  });
  it('changes requested and pending, with the rule still to meet', () => {
    expect(reviewState({ status: 'changes_requested', approval: { state: 'changes_requested', approvers: [], required: req(2, true) } })).toEqual({ tone: 'bad', text: 'Changes requested', detail: 'Two different people must approve' });
    expect(reviewState({ status: 'open', approval: { state: 'pending', approvers: ['human:bo'], required: req(2, true) } })).toEqual({ tone: 'wait', text: '1 of 2 approvals', detail: 'Two different people must approve' });
    expect(reviewState({ status: 'open', approval: { state: 'pending', approvers: [], required: req(1) } })).toEqual({ tone: 'wait', text: '0 of 1 approval', detail: null });
  });
});
