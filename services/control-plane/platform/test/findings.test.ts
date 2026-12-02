import { describe, expect, it } from 'vitest';
import type { EvidenceInputLike } from '../src/common/contracts.js';
import { PlatformError } from '../src/common/errors.js';
import type { Actor } from '../src/common/tx.js';
import { ManualClock } from '../src/common/util.js';
import { computeEvidenceId, computeLineageKey, normalizeEvidenceInput, type StoredEvidence } from '../src/evidence/core.js';
import { FindingsService, InMemoryFindingsStore, findingProofLevel, hasVerifiedFix, isBlockingFinding, type ReportFindingInput } from '../src/evidence/findings.js';
import { evaluateGate } from '../src/evidence/gates.js';
import { EvidenceService, type EvidenceContextResolver } from '../src/evidence/evidence.service.js';
import type { PgEvidenceRepository } from '../src/evidence/pg-repo.js';

const T = 't1';
const NOW = new Date('2026-12-01T12:00:00Z');
let n = 0;
function ev(method: string, result: StoredEvidence['result'], over: Partial<EvidenceInputLike> = {}): StoredEvidence {
  const input = normalizeEvidenceInput({
    tenantId: T, projectId: 'p1', subject: { kind: 'task', id: 'task1' }, operation: `${method}#${n++}`, method, result, confidence: 'observed', authority: 'our_run',
    producer: { principal: 'harness' }, ...over,
  });
  return { ...input, evidenceId: computeEvidenceId(input), lineageKey: computeLineageKey(input), evidenceVersion: 1, createdAt: NOW.toISOString() };
}
const human: Actor = { kind: 'human', id: 'alice' };
const agent: Actor = { kind: 'agent', id: 'security-reviewer' };

function setup() {
  const evidence = new Map<string, StoredEvidence>();
  const add = (e: StoredEvidence) => { evidence.set(e.evidenceId, e); return e.evidenceId; };
  const clock = new ManualClock(NOW);
  const store = new InMemoryFindingsStore();
  const svc = new FindingsService(store, async (_ctx, ids) => ids.flatMap((id) => (evidence.has(id) ? [evidence.get(id)!] : [])), clock);
  return { svc, store, add, clock };
}
const report = (over: Partial<ReportFindingInput> & { evidenceIds: string[] }): ReportFindingInput => ({
  workItemId: 'wi1', source: 'security_scan', category: 'injection', severity: 'high', title: 'SQL injection in /search', fingerprint: 'sast:sqli:search.ts:42', ...over,
});
const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return e instanceof PlatformError ? `${e.code}:${e.reason ?? ''}` : String(e); } };

describe('findings: dedupe by fingerprint', () => {
  it('re-reporting the same fingerprint merges evidence and refs, never duplicates', async () => {
    const { svc, add } = setup();
    const e1 = add(ev('sast', 'failed')); const e2 = add(ev('dast', 'failed'));
    const a = await svc.report(T, report({ evidenceIds: [e1], acceptanceRefs: ['AC-1'], severity: 'medium' }), agent);
    const b = await svc.report(T, report({ evidenceIds: [e2, e1], acceptanceRefs: ['AC-2'], severity: 'high' }), agent);
    expect(a.merged).toBe(false); expect(b.merged).toBe(true);
    expect(b.finding.findingId).toBe(a.finding.findingId);
    expect(b.finding.evidenceIds).toEqual([e1, e2]);
    expect(b.finding.acceptanceRefs).toEqual(['AC-1', 'AC-2']);
    expect(b.finding.severity).toBe('high');
    expect(await svc.list(T, 'wi1')).toHaveLength(1);
  });
  it('same fingerprint on another work item / tenant is a different finding; missing fingerprint is derived', async () => {
    const { svc, add } = setup();
    const e1 = add(ev('sast', 'failed'));
    await svc.report(T, report({ evidenceIds: [e1] }), agent);
    await svc.report(T, report({ workItemId: 'wi2', evidenceIds: [e1] }), agent);
    expect(await svc.list(T, 'wi1')).toHaveLength(1);
    expect(await svc.list(T, 'wi2')).toHaveLength(1);
    const { fingerprint: _fp, ...noFp } = report({ evidenceIds: [e1] });
    const x = await svc.report(T, { ...noFp, title: 'XSS in profile' }, agent);
    const y = await svc.report(T, { ...noFp, title: '  xss in PROFILE ' }, agent);
    expect(y.merged).toBe(true); expect(y.finding.findingId).toBe(x.finding.findingId);
  });
  it('requires ≥1 evidence id that exists', async () => {
    const { svc } = setup();
    expect(await code(svc.report(T, report({ evidenceIds: [] }), agent))).toBe('BAD_INPUT:FINDING_NO_EVIDENCE');
    expect(await code(svc.report(T, report({ evidenceIds: ['ev_missing'] }), agent))).toBe('BAD_INPUT:FINDING_EVIDENCE_UNKNOWN');
  });
});

describe('findings: proof level is computed from evidence (proof ladder), never caller-set', () => {
  it('ranks observations on the core ladder; model reasoning stays P0', () => {
    expect(findingProofLevel([ev('review', 'failed', { authority: 'model_reasoning' })])).toBe('P0');
    expect(findingProofLevel([ev('sast', 'failed')])).toBe('P1');
    expect(findingProofLevel([ev('sast', 'failed'), ev('integration_test', 'failed')])).toBe('P3');
    expect(findingProofLevel([ev('integration_test', 'skipped')])).toBe('P0');
  });
  it('an agent-supplied proofLevel / verificationStatus is ignored', async () => {
    const { svc, add } = setup();
    const e1 = add(ev('review', 'failed', { authority: 'model_reasoning' }));
    const sneaky = { ...report({ evidenceIds: [e1] }), proofLevel: 'P4', verificationStatus: 'fix_verified', disposition: 'fixed' } as unknown as ReportFindingInput;
    const { finding } = await svc.report(T, sneaky, agent);
    expect(finding.proofLevel).toBe('P0');
    expect(finding.verificationStatus).toBe('unverified');
    expect(finding.disposition).toBe('open');
    const e2 = add(ev('e2e', 'failed'));
    const r = await svc.recordRetest(T, finding.findingId, { result: 'still_present', evidenceIds: [e2] }, agent);
    expect(r.finding.proofLevel).toBe('P3');
    expect(r.finding.verificationStatus).toBe('reproduced');
  });
});

describe('findings: fixed requires a verified retest; still_present regresses', () => {
  it('fixed is refused without a not_reproduced retest after the latest still_present', async () => {
    const { svc, add } = setup();
    const { finding } = await svc.report(T, report({ evidenceIds: [add(ev('sast', 'failed'))] }), agent);
    expect(await code(svc.setDisposition(T, finding.findingId, { disposition: 'fixed' }, human))).toBe('CONFLICT:FINDING_FIX_UNVERIFIED');
    await svc.recordRetest(T, finding.findingId, { result: 'inconclusive', evidenceIds: [add(ev('sast', 'blocked'))] }, agent);
    expect(await code(svc.setDisposition(T, finding.findingId, { disposition: 'fixed' }, agent))).toBe('CONFLICT:FINDING_FIX_UNVERIFIED');
    await svc.recordRetest(T, finding.findingId, { result: 'not_reproduced', evidenceIds: [add(ev('sast', 'passed'))] }, agent);
    await svc.recordRetest(T, finding.findingId, { result: 'still_present', evidenceIds: [add(ev('sast', 'failed'))] }, agent);
    expect(await code(svc.setDisposition(T, finding.findingId, { disposition: 'fixed' }, agent))).toBe('CONFLICT:FINDING_FIX_UNVERIFIED');
    const r = await svc.recordRetest(T, finding.findingId, { result: 'not_reproduced', evidenceIds: [add(ev('integration_test', 'passed'))], commitSha: 'abc123' }, agent);
    expect(r.retest.commitSha).toBe('abc123');
    expect(r.finding.counterevidenceIds).toHaveLength(2);
    const fixed = await svc.setDisposition(T, finding.findingId, { disposition: 'fixed' }, agent);
    expect(fixed.disposition).toBe('fixed');
    expect(fixed.verificationStatus).toBe('fix_verified');
  });
  it('a retest needs ≥1 evidence id (also checked to exist)', async () => {
    const { svc, add } = setup();
    const { finding } = await svc.report(T, report({ evidenceIds: [add(ev('sast', 'failed'))] }), agent);
    expect(await code(svc.recordRetest(T, finding.findingId, { result: 'not_reproduced', evidenceIds: [] }, agent))).toBe('BAD_INPUT:RETEST_NO_EVIDENCE');
    expect(await code(svc.recordRetest(T, finding.findingId, { result: 'not_reproduced', evidenceIds: ['ev_nope'] }, agent))).toBe('BAD_INPUT:FINDING_EVIDENCE_UNKNOWN');
    expect(await svc.retests(T, finding.findingId)).toHaveLength(0);
    expect(await code(svc.recordRetest(T, 'fnd_missing', { result: 'inconclusive', evidenceIds: [add(ev('sast', 'blocked'))] }, agent))).toBe('NOT_FOUND:');
  });
  it('a later still_present retest sets regressed and reopens; a new verified retest can fix it again', async () => {
    const { svc, add, clock } = setup();
    const { finding } = await svc.report(T, report({ evidenceIds: [add(ev('sast', 'failed'))] }), agent);
    await svc.recordRetest(T, finding.findingId, { result: 'not_reproduced', evidenceIds: [add(ev('sast', 'passed'))] }, agent);
    await svc.setDisposition(T, finding.findingId, { disposition: 'fixed' }, agent);
    clock.advance(60_000);
    const reg = await svc.recordRetest(T, finding.findingId, { result: 'still_present', evidenceIds: [add(ev('sast', 'failed'))] }, agent);
    expect(reg.finding.verificationStatus).toBe('regressed');
    expect(reg.finding.disposition).toBe('open');
    expect(isBlockingFinding(reg.finding)).toBe(true);
    clock.advance(60_000);
    await svc.recordRetest(T, finding.findingId, { result: 'not_reproduced', evidenceIds: [add(ev('sast', 'passed'))] }, agent);
    const again = await svc.setDisposition(T, finding.findingId, { disposition: 'fixed' }, agent);
    expect(again.verificationStatus).toBe('fix_verified');
  });
  it('a still_present retest dated BEFORE the verifying retest does not regress the fix', async () => {
    const { svc, add } = setup();
    const { finding } = await svc.report(T, report({ evidenceIds: [add(ev('sast', 'failed'))] }), agent);
    await svc.recordRetest(T, finding.findingId, { result: 'not_reproduced', evidenceIds: [add(ev('sast', 'passed'))], runAt: '2026-12-01T11:00:00Z' }, agent);
    await svc.setDisposition(T, finding.findingId, { disposition: 'fixed' }, agent);
    const late = await svc.recordRetest(T, finding.findingId, { result: 'still_present', evidenceIds: [add(ev('sast', 'failed'))], runAt: '2026-12-01T10:00:00Z' }, agent);
    expect(late.finding.disposition).toBe('fixed');
    expect(late.finding.verificationStatus).toBe('fix_verified');
  });
  it('hasVerifiedFix is order-sensitive', () => {
    expect(hasVerifiedFix([])).toBe(false);
    expect(hasVerifiedFix([{ result: 'not_reproduced', evidenceIds: ['e'] }])).toBe(true);
    expect(hasVerifiedFix([{ result: 'not_reproduced', evidenceIds: ['e'] }, { result: 'still_present', evidenceIds: ['e'] }])).toBe(false);
    expect(hasVerifiedFix([{ result: 'not_reproduced', evidenceIds: [] }])).toBe(false);
    expect(hasVerifiedFix([{ result: 'still_present', evidenceIds: ['e'] }, { result: 'not_reproduced', evidenceIds: ['e'] }, { result: 'inconclusive', evidenceIds: ['e'] }])).toBe(true);
  });
});

describe('findings: judgement dispositions need a human and a reason', () => {
  for (const d of ['accepted_risk', 'false_positive', 'wont_fix'] as const) {
    it(`${d}: agent refused, human without reason refused, human with reason stored`, async () => {
      const { svc, add } = setup();
      const { finding } = await svc.report(T, report({ evidenceIds: [add(ev('sast', 'failed'))] }), agent);
      expect(await code(svc.setDisposition(T, finding.findingId, { disposition: d, reason: 'because' }, agent))).toBe('PERMISSION_DENIED:FINDING_HUMAN_REQUIRED');
      expect(await code(svc.setDisposition(T, finding.findingId, { disposition: d, reason: '  ' }, human))).toBe('BAD_INPUT:FINDING_REASON_REQUIRED');
      const f = await svc.setDisposition(T, finding.findingId, { disposition: d, reason: 'compensating WAF rule R-12' }, human);
      expect(f).toMatchObject({ disposition: d, dispositionReason: 'compensating WAF rule R-12', dispositionBy: 'human:alice' });
      expect(isBlockingFinding(f)).toBe(false);
      expect((await svc.get(T, finding.findingId))?.disposition).toBe(d);
    });
  }
});

describe('G4 reads persisted findings', () => {
  const resolver: EvidenceContextResolver = {
    forTask: async () => { throw new Error('unused'); },
    forWorkItem: async (_t, id) => ({ workItemId: id, projectId: 'p1', tier: 'T2', acceptanceCriteria: [], blockingOpenQuestions: 0 }),
  };
  const scans = ['sast', 'sca', 'secret_scan'].map((m) => ev(m, 'passed', { subject: { kind: 'work_item', id: 'wi1' } }));
  function fakeRepo(): PgEvidenceRepository {
    const repo = {
      runInTx: (_t: string, fn: (ctx: { tenantId: string }) => Promise<unknown>) => fn({ tenantId: T }),
      listUnknowns: async () => [], listApprovals: async () => [], insertGateResult: async () => undefined, listGateResults: async () => [],
      listBindings: async () => scans.map((e) => ({ tenantId: T, evidenceId: e.evidenceId, targetKind: 'work_item', targetId: 'wi1', role: 'proof', boundAt: NOW.toISOString() })),
      getEvidenceMany: async () => scans, latestVersions: async () => ({}),
    };
    return new Proxy(repo, { get: (o, k) => (k in o ? (o as Record<string | symbol, unknown>)[k] : async () => []) }) as unknown as PgEvidenceRepository;
  }
  it('a persisted open high finding fails G4; once fixed (verified) it no longer does', async () => {
    const { svc, add } = setup();
    const evidence = new EvidenceService(fakeRepo(), resolver, undefined, undefined, { now: () => NOW }, 900, svc);
    const before = await evidence.evaluateGates(T, { workItemId: 'wi1' }, { gates: ['G4'] });
    expect(before.gates[0]!.status).toBe('passed');
    const { finding } = await svc.report(T, report({ evidenceIds: [add(ev('sast', 'failed'))] }), agent);
    const open = await evidence.evaluateGates(T, { workItemId: 'wi1' }, { gates: ['G4'] });
    expect(open.gates[0]!.status).toBe('failed');
    expect(open.gates[0]!.reasons.join(' ')).toContain(finding.findingId);
    await svc.recordRetest(T, finding.findingId, { result: 'not_reproduced', evidenceIds: [add(ev('sast', 'passed'))] }, agent);
    await svc.setDisposition(T, finding.findingId, { disposition: 'fixed' }, agent);
    expect((await evidence.evaluateGates(T, { workItemId: 'wi1' }, { gates: ['G4'] })).gates[0]!.status).toBe('passed');
    await svc.recordRetest(T, finding.findingId, { result: 'still_present', evidenceIds: [add(ev('sast', 'failed'))] }, agent);
    const reg = await evidence.evaluateGates(T, { workItemId: 'wi1' }, { gates: ['G4'] });
    expect(reg.gates[0]!.status).toBe('failed');
    expect(reg.gates[0]!.reasons.join(' ')).toContain(finding.findingId);
    expect((await svc.get(T, finding.findingId))?.verificationStatus).toBe('regressed');
  });
  it('medium findings and human-accepted findings do not block; caller-passed findings still count', async () => {
    const { svc, add } = setup();
    const evidence = new EvidenceService(fakeRepo(), resolver, undefined, undefined, { now: () => NOW }, 900, svc);
    await svc.report(T, report({ fingerprint: 'm', severity: 'medium', evidenceIds: [add(ev('sast', 'failed'))] }), agent);
    const { finding } = await svc.report(T, report({ fingerprint: 'c', severity: 'critical', evidenceIds: [add(ev('sast', 'failed'))] }), agent);
    await svc.setDisposition(T, finding.findingId, { disposition: 'false_positive', reason: 'test fixture, not shipped' }, human);
    expect((await evidence.evaluateGates(T, { workItemId: 'wi1' }, { gates: ['G4'] })).gates[0]!.status).toBe('passed');
    const passedIn = await evidence.evaluateGates(T, { workItemId: 'wi1' }, { gates: ['G4'], securityFindings: [{ findingId: 'ext1', severity: 'high', disposition: 'open' }] });
    expect(passedIn.gates[0]!.status).toBe('failed');
  });
  it('evaluateGate itself is unchanged for callers without persisted findings', () => {
    const g = evaluateGate({ gateResultId: 'gr', tenantId: T, workItemId: 'wi1', gate: 'G4', tier: 'T2', acceptanceCriteria: [], evidence: [], bindings: [], now: NOW, requirements: { requiredMethods: [] } });
    expect(g.result.status).toBe('passed');
  });
});

describe('GQ (QA sign-off) over the plan, persisted findings and the qa_signoff approval', () => {
  const gp = (gate: string) => ({ gateResultId: `gr_${gate}`, tenantId: T, taskId: 't', workItemId: 'wi1', gate, status: 'passed', evidenceIds: ['ev_t'], evidenceVersions: {}, reasons: [], evaluatedAt: NOW.toISOString() });
  const tasks = [{ taskId: 't_dev', status: 'completed', role: 'developer', title: 'reset endpoint', acceptanceRefs: ['AC-1'] }, { taskId: 't_ver', status: 'completed', role: 'verifier', acceptanceRefs: ['AC-1'] }];
  const resolver: EvidenceContextResolver = {
    forTask: async () => { throw new Error('unused'); },
    forWorkItem: async (_t, id) => ({ workItemId: id, projectId: 'p1', tier: 'T2', acceptanceCriteria: [], blockingOpenQuestions: 0 }),
    tasksOfWorkItem: async () => tasks,
  };
  function fakeRepo(approvals: unknown[]): PgEvidenceRepository {
    const repo = {
      runInTx: (_t: string, fn: (ctx: { tenantId: string }) => Promise<unknown>) => fn({ tenantId: T }),
      listUnknowns: async () => [], listApprovals: async () => approvals, insertGateResult: async () => undefined,
      listGateResults: async (_c: unknown, q: { taskId?: string }) => (q.taskId ? ['G1', 'G2', 'G3', 'G4', 'GD'].map(gp) : []),
      listBindings: async () => [], getEvidenceMany: async () => [], latestVersions: async () => ({}),
    };
    return new Proxy(repo, { get: (o, k) => (k in o ? (o as Record<string | symbol, unknown>)[k] : async () => []) }) as unknown as PgEvidenceRepository;
  }
  const signoff = { approvalId: 'ap_qa', tenantId: T, workItemId: 'wi1', action: 'qa_signoff:wi1', sideEffectClass: 'SE0', packageHash: 'h', requestedBy: 'orchestrator', approver: 'human:qa', decision: 'approved', requestedAt: NOW.toISOString(), decidedAt: NOW.toISOString(), expiresAt: '2099-01-01T00:00:00Z' };

  it('blocked on the sign-off only, failed on an open high bug, passed once signed off and the bug is fixed', async () => {
    const { svc, add } = setup();
    const unsigned = new EvidenceService(fakeRepo([]), resolver, undefined, undefined, { now: () => NOW }, 900, svc);
    const b = (await unsigned.evaluateGates(T, { workItemId: 'wi1' }, { gates: ['GQ'] })).gates[0]!;
    expect(b.status).toBe('blocked');
    expect(b.reasons).toContain('BLOCK missing approved approval: qa_signoff');

    const signed = new EvidenceService(fakeRepo([signoff]), resolver, undefined, undefined, { now: () => NOW }, 900, svc);
    expect((await signed.evaluateGates(T, { workItemId: 'wi1' }, { gates: ['GQ'] })).gates[0]!.status).toBe('passed');
    const { finding } = await svc.report(T, report({ evidenceIds: [add(ev('sast', 'failed'))] }), agent);
    const f = (await signed.evaluateGates(T, { workItemId: 'wi1' }, { gates: ['GQ'] })).gates[0]!;
    expect(f.status).toBe('failed');
    expect(f.reasons.join(' ')).toContain(finding.findingId);
    const qa = await signed.qaReport(T, 'wi1');
    expect(qa).toMatchObject({ verdict: 'failed', verifier: { status: 'passed', taskId: 't_ver' }, totals: { tasks: 2, proven: 1, blockingBugs: 1 } });
    expect(qa.bugs.map((x) => x.id)).toContain(finding.findingId);
  });
});
