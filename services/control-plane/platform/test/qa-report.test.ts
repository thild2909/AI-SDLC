import { describe, expect, it } from 'vitest';
import type { Approval } from '../src/common/contracts.js';
import type { FindingRecord } from '../src/evidence/findings.js';
import { buildQaReport, onlySignoffMissing, type QaTask } from '../src/evidence/qa-report.js';
import { workItemGates } from '../src/evidence/gates.js';
import type { ResultPrEvidence } from '../src/evidence/pr-evidence.js';

const NOW = new Date('2026-12-02T10:00:00Z');
const pass = { status: 'passed' as const, evidenceIds: ['ev1'], reasons: [] };
const dev = (id: string, acs: string[], over: Partial<QaTask> = {}): QaTask => ({ taskId: id, role: 'developer', status: 'completed', acceptanceRefs: acs, latestGates: { G1: pass, G2: pass, G3: pass, G4: pass, GD: pass }, ...over });
const verifier = (over: Partial<QaTask> = {}): QaTask => ({ taskId: 't_v', role: 'verifier', status: 'completed', acceptanceRefs: ['AC-1', 'AC-2'], latestGates: { G1: pass, G2: pass, G3: pass }, ...over });
const signoff = (decision: Approval['decision'] = 'approved'): Approval => ({ approvalId: 'ap_qa', tenantId: 't', workItemId: 'wi1', action: 'qa_signoff:wi1', sideEffectClass: 'SE0', packageHash: 'h', requestedBy: 'orchestrator', approver: 'user:qa', decision, requestedAt: NOW.toISOString(), expiresAt: '2027-01-01T00:00:00Z' });
const finding = (over: Partial<FindingRecord> = {}): FindingRecord => ({
  findingId: 'f1', tenantId: 't', workItemId: 'wi1', source: 'test', category: 'regression', severity: 'high', title: 'reset link expires immediately', fingerprint: 'fp',
  disposition: 'open', verificationStatus: 'reproduced', proofLevel: 'P2', publication: 'internal', acceptanceRefs: ['AC-1'], evidenceIds: ['ev9'], counterevidenceIds: [], reportedBy: 'agent:qa', createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), ...over,
});
const report = (tasks: QaTask[], extra: { findings?: FindingRecord[]; approvals?: Approval[]; tier?: 'T1' | 'T2' } = {}) =>
  buildQaReport({ workItemId: 'wi1', tier: extra.tier ?? 'T2', tasks, findings: extra.findings ?? [], approvals: extra.approvals ?? [], now: NOW });

describe('QA report / GQ (work-item QA sign-off, SDLC stage 6)', () => {
  it('passes with every task green, the verifier green on the integrated result, every AC proven and a QA sign-off (T2)', () => {
    const r = report([dev('t_1', ['AC-1']), dev('t_2', ['AC-2']), verifier()], { approvals: [signoff()] });
    expect(r.verdict).toBe('passed');
    expect(r.totals).toMatchObject({ tasks: 3, completed: 3, acceptance: 2, proven: 2, openBugs: 0 });
    expect(r.verifier.status).toBe('passed');
    expect(r.signoff).toMatchObject({ required: true, approvalId: 'ap_qa', decision: 'approved', by: 'user:qa' });
  });
  it('T2 without the sign-off is blocked on the approval only (the orchestrator then asks for it)', () => {
    const r = report([dev('t_1', ['AC-1']), verifier()]);
    expect(r.verdict).toBe('blocked');
    expect(onlySignoffMissing(r)).toBe(true);
    expect(onlySignoffMissing(report([dev('t_1', ['AC-1']), verifier()], { approvals: [signoff('rejected')] }))).toBe(false);
  });
  it('T1 needs no human sign-off', () => {
    const r = report([{ ...dev('t_1', ['AC-1']), latestGates: { G1: pass, G2: pass, G3: pass } }, verifier()], { tier: 'T1' });
    expect(r.verdict).toBe('passed');
    expect(r.signoff.required).toBe(false);
  });
  it('a failing verifier (regression on the merged heads) fails the sign-off', () => {
    const r = report([dev('t_1', ['AC-1']), verifier({ latestGates: { G1: pass, G2: { status: 'failed', evidenceIds: [], reasons: ['unit failed'] }, G3: pass } })], { approvals: [signoff()] });
    expect(r.verdict).toBe('failed');
    expect(r.verifier.status).toBe('failed');
    expect(r.bugs.some((b) => b.source === 'gate' && b.taskId === 't_v')).toBe(true);
  });
  it('a missing verifier, an unproven AC or an unfinished task block it', () => {
    expect(report([dev('t_1', ['AC-1'])], { approvals: [signoff()] }).blockers).toContain('no independent verifier task: the integrated result was not re-tested');
    const unproven = report([dev('t_1', ['AC-1'], { latestGates: { G1: pass, G2: pass, G3: { status: 'blocked', evidenceIds: [], reasons: [] }, G4: pass, GD: pass } }), verifier({ acceptanceRefs: [] })], { approvals: [signoff()] });
    expect(unproven.verdict).toBe('blocked');
    expect(unproven.bugs.map((b) => b.id)).toContain('coverage:AC-1');
    expect(report([dev('t_1', ['AC-1'], { status: 'running' }), verifier()], { approvals: [signoff()] }).blockers).toContain('task t_1 is running');
  });
  it('open critical/high bugs fail it; fixed / low ones are listed or ignored', () => {
    const r = report([dev('t_1', ['AC-1']), verifier()], { approvals: [signoff()], findings: [finding(), finding({ findingId: 'f2', severity: 'low', fingerprint: 'fp2' }), finding({ findingId: 'f3', disposition: 'fixed', verificationStatus: 'fix_verified', fingerprint: 'fp3' })] });
    expect(r.verdict).toBe('failed');
    expect(r.bugs.filter((b) => b.source === 'finding').map((b) => b.id)).toEqual(['f1', 'f2']);
    expect(r.totals.blockingBugs).toBe(1);
    expect(report([dev('t_1', ['AC-1']), verifier()], { approvals: [signoff()], findings: [finding({ verificationStatus: 'regressed', disposition: 'fixed' })] }).verdict).toBe('failed');
  });
  it('cancelled tasks (superseded plan rounds) are ignored; GQ is a work-item gate of every tier', () => {
    expect(report([dev('t_old', ['AC-1'], { status: 'cancelled' }), dev('t_1', ['AC-1']), verifier()], { approvals: [signoff()] }).verdict).toBe('passed');
    for (const tier of ['T0', 'T1', 'T2', 'T3', 'T4'] as const) expect(workItemGates(tier)).toContain('GQ');
  });
});

describe('GQ: result pull request approvals + CI (stage 5/7)', () => {
  const at = '2026-12-02T09:00:00Z';
  const prRef = { repo: 'acme/app', number: 7, url: 'https://github.com/acme/app/pull/7', fetchedAt: at };
  const review = (over: Partial<NonNullable<ResultPrEvidence['review']>> = {}): NonNullable<ResultPrEvidence['review']> => ({
    ...prRef, evidenceId: 'ev_pr', result: 'passed', state: 'open', headSha: 'a'.repeat(40), approvals: ['ann', 'bob'], staleApprovals: [], changesRequested: [], requiredApprovals: 2, ...over,
  });
  const ci = (status: 'passed' | 'failed' | 'pending' | 'none', over: Partial<NonNullable<ResultPrEvidence['ci']>> = {}): NonNullable<ResultPrEvidence['ci']> => ({
    ...prRef, evidenceId: 'ev_ci', result: status, headSha: 'a'.repeat(40), status, checks: [{ name: 'build', state: status === 'none' ? 'passed' : status }], ...over,
  });
  const green = () => [dev('t_1', ['AC-1']), verifier()];
  const withPr = (pullRequest: ResultPrEvidence | undefined, tier: 'T1' | 'T2' = 'T2') =>
    buildQaReport({ workItemId: 'wi1', tier, tasks: tier === 'T1' ? [{ ...dev('t_1', ['AC-1']), latestGates: { G1: pass, G2: pass, G3: pass } }, verifier()] : green(), findings: [], approvals: [signoff()], now: NOW, ...(pullRequest ? { pullRequest } : {}) });

  it('no result PR ⇒ not applicable, never blocking', () => {
    const r = withPr(undefined);
    expect(r.verdict).toBe('passed');
    expect(r.pullRequest).toMatchObject({ applicable: false, reason: expect.stringContaining('not configured'), approvals: { status: 'not_applicable' }, ci: { status: 'not_applicable' } });
  });
  it('T2: minReviewers (2) human approvals on the head + green CI pass; evidence is cited', () => {
    const r = withPr({ review: review(), ci: ci('passed') });
    expect(r.verdict).toBe('passed');
    expect(r.pullRequest).toMatchObject({ applicable: true, number: 7, approvals: { status: 'satisfied', required: 2, count: 2 }, ci: { status: 'passed' } });
    expect(r.evidenceIds).toEqual(expect.arrayContaining(['ev_pr', 'ev_ci']));
  });
  it('T2: missing approvals block (the orchestrator waits); stale approvals are listed', () => {
    const r = withPr({ review: review({ approvals: ['ann'], staleApprovals: ['bob'] }), ci: ci('passed') });
    expect(r.verdict).toBe('blocked');
    expect(r.blockers).toEqual([expect.stringMatching(/^pull request approvals missing: 1\/2 on #7 .*stale \(older head\): bob/)]);
    expect(onlySignoffMissing(r)).toBe(false);
  });
  it('changes requested and failing CI fail; pending CI blocks with "CI pending"; no CI configured is not applicable', () => {
    expect(withPr({ review: review({ changesRequested: ['cid'] }), ci: ci('passed') }).failures).toEqual(['pull request #7: changes requested by cid']);
    const failed = withPr({ review: review(), ci: ci('failed') });
    expect(failed.verdict).toBe('failed');
    expect(failed.failures[0]).toMatch(/^CI failed on aaaaaaaaaaaa \(#7\): build/);
    expect(withPr({ review: review(), ci: ci('pending') }).blockers).toEqual([expect.stringMatching(/^CI pending on aaaaaaaaaaaa/)]);
    const none = withPr({ review: review(), ci: ci('none', { checks: [] }) });
    expect(none.verdict).toBe('passed');
    expect(none.pullRequest.ci.status).toBe('not_configured');
  });
  it('T1 needs no PR approvals, but CI still counts; GitHub unreachable blocks (CI status unavailable)', () => {
    expect(withPr({ review: review({ approvals: [], requiredApprovals: 0 }), ci: ci('passed') }, 'T1')).toMatchObject({ verdict: 'passed', pullRequest: { approvals: { status: 'not_required', required: 0 } } });
    expect(withPr({ review: review({ approvals: [] }), ci: ci('failed') }, 'T1').verdict).toBe('failed');
    expect(withPr({ review: review(), ci: ci('none', { error: 'UNAVAILABLE: down', checks: [] }) }).blockers).toEqual([expect.stringMatching(/^CI status unavailable \(#7\)/)]);
  });
  it('a merged PR needs nothing more and reports the merge commit', () => {
    const r = withPr({ review: review({ state: 'merged', approvals: [] }), ci: ci('pending'), merge: { ...prRef, evidenceId: 'ev_m', result: 'passed', sha: 'm1', at: at, method: 'squash', alreadyMerged: false } });
    expect(r.verdict).toBe('passed');
    expect(r.pullRequest).toMatchObject({ state: 'merged', merged: { sha: 'm1', at, method: 'squash' } });
  });
});
