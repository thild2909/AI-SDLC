import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Approval, EvidenceInputLike } from '../src/common/contracts.js';
import { FilesystemBlobStore, S3BlobStore, SigV4, sha256Hex } from '../src/evidence/blob.js';
import {
  computeAcProof, computeEvidenceId, computeLineageKey, countsAsPassed, coverageMatrix, deriveCoverage, evidenceProofLevel, normalizeEvidenceInput, verifyEvidence,
  type BindingRecord, type StoredEvidence,
} from '../src/evidence/core.js';
import { buildEvidenceBundle, evaluateGate, stalenessReasons, taskGates, workItemGates } from '../src/evidence/gates.js';

const NOW = new Date('2026-12-01T12:00:00Z');
let n = 0;
function ev(method: string, result: StoredEvidence['result'], over: Partial<EvidenceInputLike> = {}): StoredEvidence {
  const input = normalizeEvidenceInput({
    tenantId: 't1', projectId: 'p1', subject: { kind: 'task', id: 'task1' }, operation: `${method}#${n++}`, method, result, confidence: 'observed', authority: 'our_run',
    producer: { principal: 'harness' }, ...over,
  });
  return { ...input, evidenceId: computeEvidenceId(input), lineageKey: computeLineageKey(input), evidenceVersion: 1, createdAt: NOW.toISOString() };
}
const bind = (e: StoredEvidence, kind = 'task', id = 'task1', role: BindingRecord['role'] = 'proof', boundAt = '2026-12-01T11:00:00Z'): BindingRecord => ({ tenantId: 't1', evidenceId: e.evidenceId, targetKind: kind, targetId: id, role, boundAt });
const approval = (over: Partial<Approval>): Approval => ({ approvalId: 'ap_1', tenantId: 't1', action: 'waive:G2', sideEffectClass: 'SE2', packageHash: 'h', requestedBy: 'agent', requestedAt: NOW.toISOString(), expiresAt: '2027-01-01T00:00:00Z', ...over });
const base = { gateResultId: 'gr', tenantId: 't1', taskId: 'task1', tier: 'T1' as const, acceptanceCriteria: [{ acId: 'AC-1', minProofLevel: 'P2' as const, verificationMethods: ['unit_test' as const] }], now: NOW };

describe('INVARIANT: not_run / skipped / missing evidence ≠ passed', () => {
  it('only result=passed, observed, non-model, non-empty runs count', () => {
    for (const r of ['skipped', 'not_run', 'blocked', 'waived', 'failed'] as const) expect(countsAsPassed(ev('lint', r))).toBe(false);
    expect(countsAsPassed(ev('lint', 'passed'))).toBe(true);
    expect(countsAsPassed(ev('unit_test', 'passed', { coverage: { status: 'complete', examined: 0 } }))).toBe(false);
    expect(evidenceProofLevel(ev('unit_test', 'passed', { authority: 'model_reasoning' }))).toBe('P0');
    expect(evidenceProofLevel(ev('e2e', 'passed', { confidence: 'inferred' }))).toBe('P0');
    expect(evidenceProofLevel(ev('integration_test', 'passed'))).toBe('P3');
  });
  it('G2 is blocked (not passed) when lint was skipped or typecheck missing', () => {
    const lint = ev('lint', 'skipped');
    const g = evaluateGate({ ...base, gate: 'G2', evidence: [lint], bindings: [bind(lint)] });
    expect(g.result.status).toBe('blocked');
    expect(g.result.reasons.join(' ')).toMatch(/lint has no valid pass.*missing evidence: typecheck/s);
  });
  it('G2 passes with trustworthy lint + typecheck; a current failure fails it', () => {
    const lint = ev('lint', 'passed'); const tc = ev('typecheck', 'passed');
    expect(evaluateGate({ ...base, gate: 'G2', evidence: [lint, tc], bindings: [bind(lint), bind(tc)] }).result).toMatchObject({ status: 'passed', proofLevel: 'P1' });
    const bad = ev('lint', 'failed');
    expect(evaluateGate({ ...base, gate: 'G2', evidence: [lint, tc, bad], bindings: [bind(lint), bind(tc), bind(bad)] }).result.status).toBe('failed');
  });
  it('G3 per AC: unexamined / insufficient proof block; counterevidence fails', () => {
    expect(evaluateGate({ ...base, gate: 'G3', evidence: [], bindings: [] }).result.status).toBe('blocked');
    const lint = ev('lint', 'passed');
    expect(computeAcProof(base.acceptanceCriteria[0]!, { evidence: [lint], bindings: [bind(lint, 'acceptance_criterion', 'AC-1')], tier: 'T1' }).result).toBe('insufficient_proof');
    const unit = ev('unit_test', 'passed'); const counter = ev('e2e', 'failed');
    const p = computeAcProof(base.acceptanceCriteria[0]!, { evidence: [unit, counter], bindings: [bind(unit, 'acceptance_criterion', 'AC-1'), bind(counter, 'acceptance_criterion', 'AC-1', 'counterevidence')], tier: 'T1' });
    expect(p.result).toBe('failed');
  });
  it('unknowns ≥ medium block every gate', () => {
    const lint = ev('lint', 'passed'); const tc = ev('typecheck', 'passed');
    const g = evaluateGate({ ...base, gate: 'G2', evidence: [lint, tc], bindings: [bind(lint), bind(tc)], unknowns: [{ unknownId: 'u1', tenantId: 't1', question: '?', severity: 'medium', status: 'open', probes: [], evidenceFor: [], evidenceAgainst: [], revision: 1 }] });
    expect(g.result.status).toBe('blocked');
  });
});

describe('INVARIANT: a waiver needs an approved, unexpired approval for exactly that gate', () => {
  const lint = ev('lint', 'skipped');
  const input = { ...base, gate: 'G2' as const, evidence: [lint], bindings: [bind(lint)], waiver: { approvalId: 'ap_1' } };
  it('no approval / pending / rejected / expired / wrong action ⇒ not waived', () => {
    expect(evaluateGate({ ...input, approvals: [] }).result.status).toBe('blocked');
    expect(evaluateGate({ ...input, approvals: [approval({})] }).result.status).toBe('blocked');
    expect(evaluateGate({ ...input, approvals: [approval({ decision: 'rejected' })] }).result.status).toBe('blocked');
    expect(evaluateGate({ ...input, approvals: [approval({ decision: 'approved', expiresAt: '2026-01-01T00:00:00Z' })] }).result.status).toBe('blocked');
    expect(evaluateGate({ ...input, approvals: [approval({ decision: 'approved', action: 'waive:G3' })] }).result.reasons.join()).toMatch(/waiver rejected/);
  });
  it('approved waive:G2 approval ⇒ waived with the approval id recorded', () => {
    expect(evaluateGate({ ...input, approvals: [approval({ decision: 'approved' })] }).result).toMatchObject({ status: 'waived', waiverApprovalId: 'ap_1' });
  });
});

describe('content addressing, lineage, staleness, coverage, bundle', () => {
  it('ids are content hashes (summary excluded); tampering is detected', () => {
    const a = ev('lint', 'passed', { operation: 'x', summary: 'one' });
    const b = ev('lint', 'passed', { operation: 'x', summary: 'two' });
    expect(a.evidenceId).toBe(b.evidenceId);
    expect(a.evidenceId).toMatch(/^ev_[0-9a-f]{64}$/);
    expect(verifyEvidence(a).ok).toBe(true);
    expect(verifyEvidence({ ...a, result: 'failed' }).ok).toBe(false);
  });
  it('a newer version in the lineage makes a gate stale', () => {
    const lint = ev('lint', 'passed');
    const g = evaluateGate({ ...base, gate: 'G2', evidence: [lint, ev('typecheck', 'passed')], bindings: [bind(lint)] }).result;
    expect(stalenessReasons({ ...g, evidenceVersions: { [lint.evidenceId]: 1 } }, { evidence: [lint], latestVersions: { [lint.lineageKey]: 2 }, bindings: [] })[0]).toMatch(/superseded/);
  });
  it('later evidence on a shared AC target: extra passing proof keeps a passed gate current; failures/counterevidence stale it', () => {
    const g = { gateResultId: 'gr1', tenantId: 't1', gate: 'G3' as const, status: 'passed' as const, evidenceIds: [], evidenceVersions: {}, reasons: [], evaluatedAt: NOW.toISOString() };
    const later = (e: ReturnType<typeof ev>, role: 'proof' | 'counterevidence' = 'proof') => ({ ...bind(e, 'acceptance_criterion', 's:AC-1', role), boundAt: new Date(NOW.getTime() + 1000).toISOString() });
    const keys = new Set(['acceptance_criterion:s:AC-1']);
    const pass = ev('unit_test', 'passed', { operation: 'verifier-rerun' });
    const fail = ev('unit_test', 'failed', { operation: 'verifier-rerun-2' });
    expect(stalenessReasons(g, { evidence: [pass], latestVersions: {}, bindings: [later(pass)], targetKeys: keys })).toEqual([]);
    expect(stalenessReasons(g, { evidence: [fail], latestVersions: {}, bindings: [later(fail)], targetKeys: keys })[0]).toMatch(/after evaluation/);
    expect(stalenessReasons(g, { evidence: [pass], latestVersions: {}, bindings: [later(pass, 'counterevidence')], targetKeys: keys })[0]).toMatch(/after evaluation/);
    expect(stalenessReasons({ ...g, status: 'blocked' }, { evidence: [pass], latestVersions: {}, bindings: [later(pass)], targetKeys: keys })[0]).toMatch(/after evaluation/);
  });
  it('coverage: a cell without a ledger row is unexamined, never clean', () => {
    const unit = ev('unit_test', 'passed');
    const rows = deriveCoverage({ tenantId: 't1', specId: 's', specVersion: 1, acIds: ['AC-1'], evidence: [unit], bindings: [bind(unit, 'acceptance_criterion', 'AC-1')], now: NOW });
    const m = coverageMatrix('s', 1, [{ acId: 'AC-1', verificationMethods: ['unit_test', 'e2e'] }, { acId: 'AC-2', verificationMethods: ['e2e'] }], rows);
    expect(m.rows[0]!.cells).toMatchObject({ unit_test: 'passed', e2e: 'unexamined' });
    expect(m.rows[1]!.unexaminedDeclared).toEqual(['e2e']);
  });
  it('bundle is verified only when every tier gate passed and every AC is proven', () => {
    const unit = ev('unit_test', 'passed');
    const g = (gate: 'G1' | 'G2' | 'G3', status: 'passed' | 'blocked') => ({ gateResultId: gate, tenantId: 't1', taskId: 'task1', gate, status, evidenceIds: [], evidenceVersions: {}, reasons: [], evaluatedAt: NOW.toISOString() });
    const p = { taskId: 'task1', specVersion: 1, commitSha: 'abc1234', tier: 'T1' as const, acceptanceCriteria: base.acceptanceCriteria, evidence: [unit], bindings: [bind(unit, 'acceptance_criterion', 'AC-1')], unknowns: [], now: NOW };
    expect(buildEvidenceBundle({ ...p, gateResults: [g('G1', 'passed'), g('G2', 'passed'), g('G3', 'passed')] }).overallStatus).toBe('verified');
    expect(buildEvidenceBundle({ ...p, gateResults: [g('G1', 'passed'), g('G2', 'blocked'), g('G3', 'passed')] }).overallStatus).toBe('unverified');
    expect(buildEvidenceBundle({ ...p, gateResults: [g('G1', 'passed'), g('G2', 'passed')] }).reasons).toContain('gate G3 not evaluated');
  });
  it('task vs work-item gate sets follow the orchestrator contract', () => {
    expect(taskGates('T0')).toEqual(['G2']);
    expect(taskGates('T2')).toEqual(['G1', 'G2', 'G3', 'G4', 'GD']);
    expect(workItemGates('T1')).toEqual(['G1', 'GQ', 'G6']);
    expect(workItemGates('T3')).toEqual(['G0', 'G1', 'G5', 'G6', 'GQ']);
  });
});

describe('blob storage (CAS)', () => {
  it('filesystem: content addressed, integrity-checked, object-locked blobs cannot be deleted', async () => {
    const root = mkdtempSync(join(tmpdir(), 'msn-blobs-'));
    const s = new FilesystemBlobStore(root);
    const ref = await s.put('t1', new TextEncoder().encode('hello'), { objectLock: true });
    expect(ref.sha256).toBe(sha256Hex('hello'));
    expect(new TextDecoder().decode(await s.get('t1', ref.sha256))).toBe('hello');
    await expect(s.delete('t1', ref.sha256)).rejects.toMatchObject({ reason: 'BLOB_LOCKED' });
    const other = await s.put('t1', new TextEncoder().encode('bye'));
    writeFileSync(join(root, 't1', other.sha256.slice(0, 2), other.sha256), 'tampered');
    await expect(s.get('t1', other.sha256)).rejects.toMatchObject({ reason: 'BLOB_INTEGRITY' });
    await expect(s.put('../x', new Uint8Array([1]))).rejects.toMatchObject({ code: 'BAD_INPUT' });
  });
  it('S3 driver signs requests with SigV4 and binds presigned uploads to the content hash', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const fake = (async (url: URL, init: { method: string; headers: Record<string, string> }) => {
      calls.push({ url: url.toString(), method: init.method, headers: init.headers });
      return new Response(null, { status: init.method === 'HEAD' && url.pathname.split('/').length > 2 ? 404 : 200 });
    }) as unknown as typeof fetch;
    const s3 = new S3BlobStore({ endpoint: 'http://localhost:58333', bucket: 'b', region: 'us-east-1', accessKey: 'AK', secretKey: 'SK' }, fake);
    await s3.put('t1', new TextEncoder().encode('x'));
    const put = calls.find((c) => c.method === 'PUT' && c.url.includes('/t1/'))!;
    expect(put.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/us-east-1\/s3\/aws4_request, SignedHeaders=.*host.*x-amz-content-sha256.*, Signature=[0-9a-f]{64}$/);
    const p = await s3.presignPut('t1', sha256Hex('x'), 'text/plain', 60);
    expect(p.uploadUrl).toContain('X-Amz-Signature=');
    expect(p.headers['x-amz-content-sha256']).toBe(sha256Hex('x'));
    // deterministic signature (AWS documented example shape): same inputs → same signature
    const signer = new SigV4({ region: 'us-east-1', accessKey: 'AK', secretKey: 'SK' });
    const at = new Date('2026-12-01T00:00:00Z');
    expect(signer.sign('GET', new URL('http://h/b/k'), {}, sha256Hex(''), at).authorization).toBe(signer.sign('GET', new URL('http://h/b/k'), {}, sha256Hex(''), at).authorization);
  });
});
