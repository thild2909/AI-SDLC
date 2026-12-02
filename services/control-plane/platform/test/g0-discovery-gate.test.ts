/**
 * Gate G0 — discovery sign-off (docs/03 §9.1, T3/T4; orchestrator wil-g0-evaluation): a current, READY discovery brief
 * (`discovery_brief` evidence recorded by the orchestrator) AND the human `discovery_signoff` approval.
 */
import { describe, expect, it } from 'vitest';
import type { Approval } from '../src/common/contracts.js';
import { computeEvidenceId, computeLineageKey, normalizeEvidenceInput, type BindingRecord, type StoredEvidence } from '../src/evidence/core.js';
import { defaultGateRequirements, evaluateGate, workItemGates } from '../src/evidence/gates.js';
import { discoveryBriefEvidence } from '../src/grpc/server.js';
import { checkWorkItemTransition } from '../src/work/state-machines.js';

const NOW = new Date('2026-12-01T12:00:00Z');
const scope = { tenantId: 't1', projectId: 'p1' };
const raw = (over: Record<string, unknown> = {}) => ({
  kind: 'discovery_brief', work_item_id: 'wi1', tier: 'T3', round: 1, ready: true, phase: 'define', gaps: [], required_topics: ['problem', 'users', 'success_metrics'],
  brief_topics: ['problem', 'users', 'success_metrics'], ...over,
});
let seq = 0;
function stored(r: Record<string, unknown>, createdAt = `2026-12-01T10:00:0${seq++}Z`): { ev: StoredEvidence; binding: BindingRecord } {
  const { input, bind } = discoveryBriefEvidence(r, scope, 'system:orchestrator');
  const n = normalizeEvidenceInput(input);
  const ev = { ...n, evidenceId: computeEvidenceId(n), lineageKey: computeLineageKey(n), evidenceVersion: 1, createdAt };
  return { ev, binding: { tenantId: 't1', evidenceId: ev.evidenceId, targetKind: bind[0]!.kind, targetId: bind[0]!.id, role: bind[0]!.role, boundAt: createdAt } };
}
const signoff = (over: Partial<Approval> = {}): Approval => ({
  approvalId: 'ap_ds', tenantId: 't1', action: 'discovery_signoff:wi1', sideEffectClass: 'SE0', packageHash: 'h', requestedBy: 'orchestrator',
  requestedAt: NOW.toISOString(), expiresAt: '2027-01-01T00:00:00Z', decision: 'approved', ...over,
});
const g0 = (evidence: StoredEvidence[], bindings: BindingRecord[], approvals: Approval[], over: Record<string, unknown> = {}) =>
  evaluateGate({ gateResultId: 'gr', tenantId: 't1', workItemId: 'wi1', gate: 'G0', tier: 'T3', acceptanceCriteria: [], evidence, bindings, approvals, now: NOW, ...over }).result;

describe('discovery_brief evidence (orchestrator → platform)', () => {
  it('a ready brief is passed, bound to the work item as verification, with full topic coverage', () => {
    const { input, bind } = discoveryBriefEvidence(raw(), scope, 'system:orchestrator');
    expect(input).toMatchObject({ method: 'discovery_brief', subject: { kind: 'work_item', id: 'wi1' }, result: 'passed', params: { tier: 'T3' }, coverage: { status: 'complete', examined: 3, total: 3 } });
    expect(bind).toEqual([{ kind: 'work_item', id: 'wi1', role: 'verification' }]);
  });
  it('open gaps (or ready=false) ⇒ blocked, never passed; gaps become DISCOVERY_GAP limitations', () => {
    const { input } = discoveryBriefEvidence(raw({ ready: false, gaps: ['users: who is affected?'] }), scope, 'p');
    expect(input.result).toBe('blocked');
    expect(input.limitations).toEqual([{ code: 'DISCOVERY_GAP', message: 'users: who is affected?' }]);
    expect(input.coverage).toMatchObject({ status: 'partial', examined: 2, total: 3 });
    // ready claimed but gaps listed: gaps win
    expect(discoveryBriefEvidence(raw({ ready: true, gaps: ['data: ?'] }), scope, 'p').input.result).toBe('blocked');
    expect(discoveryBriefEvidence(raw({ ready: 'yes' }), scope, 'p').input.result).toBe('blocked');
  });
  it('every sign-off round is a new version of the same lineage (the latest brief speaks)', () => {
    const a = stored(raw({ round: 1, ready: false, gaps: ['users: ?'] })).ev; const b = stored(raw({ round: 2 })).ev;
    expect(a.lineageKey).toBe(b.lineageKey);
    expect(a.evidenceId).not.toBe(b.evidenceId);
  });
  it('requires a work item', () => {
    expect(() => discoveryBriefEvidence(raw({ work_item_id: '' }), scope, 'p')).toThrow(/work_item_id/);
  });
});

describe('gate G0 (discovery sign-off)', () => {
  it('is a work-item gate of T3/T4 requiring the brief and the sign-off approval', () => {
    expect(workItemGates('T3')).toContain('G0');
    expect(workItemGates('T4')).toContain('G0');
    expect(workItemGates('T2')).not.toContain('G0');
    expect(defaultGateRequirements('G0', 'T3')).toMatchObject({ requiredMethods: ['discovery_brief'], requiredApprovalActions: ['discovery_signoff'] });
  });
  it('passes with a ready brief + approved sign-off', () => {
    const { ev, binding } = stored(raw());
    const r = g0([ev], [binding], [signoff()]);
    expect(r.status).toBe('passed');
    expect(r.evidenceIds).toEqual([ev.evidenceId]);
  });
  it('the approval alone is not enough: missing brief evidence ⇒ blocked', () => {
    const r = g0([], [], [signoff()]);
    expect(r.status).toBe('blocked');
    expect(r.reasons.join(' ')).toMatch(/missing evidence: discovery_brief/);
  });
  it('a ready brief without an approved sign-off ⇒ blocked (pending / rejected / expired)', () => {
    const { ev, binding } = stored(raw());
    for (const a of [[], [signoff({ decision: undefined })], [signoff({ decision: 'rejected' })], [signoff({ expiresAt: '2026-01-01T00:00:00Z' })]]) {
      const r = g0([ev], [binding], a);
      expect(r.status).toBe('blocked');
      expect(r.reasons.join(' ')).toMatch(/missing approved approval: discovery_signoff/);
    }
  });
  it('a brief with open gaps blocks G0 even when signed off, and names the gaps', () => {
    const { ev, binding } = stored(raw({ ready: false, gaps: ['success_metrics: how is success measured?'] }));
    const r = g0([ev], [binding], [signoff()]);
    expect(r.status).toBe('blocked');
    expect(r.reasons.join(' ')).toMatch(/discovery_brief has no valid pass/);
    expect(r.reasons.join(' ')).toMatch(/discovery gaps open: success_metrics: how is success measured\?/);
  });
  it('a later ready brief of the same lineage supersedes the gapped one', () => {
    const old = stored(raw({ round: 1, ready: false, gaps: ['users: ?'] }), '2026-12-01T09:00:00Z');
    const neu = stored(raw({ round: 2 }), '2026-12-01T10:00:00Z');
    const oldV = { ...old.ev, evidenceVersion: 1 }; const neuV = { ...neu.ev, evidenceVersion: 2 };
    const r = g0([oldV, neuV], [old.binding, neu.binding], [signoff()], { latestVersions: { [neuV.lineageKey]: 2 } });
    expect(r.status).toBe('passed');
    expect(r.evidenceIds).toEqual([neuV.evidenceId]);
  });
  it('a brief assessed for a lower tier does not cover the evaluated tier', () => {
    const { ev, binding } = stored(raw({ tier: 'T3' }));
    const r = evaluateGate({ gateResultId: 'gr', tenantId: 't1', workItemId: 'wi1', gate: 'G0', tier: 'T4', acceptanceCriteria: [], evidence: [ev], bindings: [binding], approvals: [signoff()], now: NOW }).result;
    expect(r.status).toBe('blocked');
    expect(r.reasons.join(' ')).toMatch(/assessed for T3 < T4/);
  });
  it('a valid waive:G0 approval waives a blocked G0', () => {
    const waiver = signoff({ approvalId: 'ap_w', action: 'waive:G0' });
    const r = g0([], [], [waiver], { waiver: { approvalId: 'ap_w' } });
    expect(r).toMatchObject({ status: 'waived', waiverApprovalId: 'ap_w' });
  });
});

describe('work item discovery → clarifying', () => {
  const actor = { kind: 'orchestrator' as const, id: 'o' };
  const summary = (status: 'passed' | 'blocked' | 'waived') => ({ requiredGates: ['G0' as const], results: [{ gate: 'G0' as const, status, gateResultId: 'gr', ...(status === 'waived' ? { waiverApprovalId: 'ap_w' } : {}) }] });
  it('`g0_passed` is guarded on the stored G0 result', () => {
    expect(checkWorkItemTransition('discovery', 'clarifying', { actor, reason: 'g0_passed' })).toMatchObject({ ok: false });
    expect(checkWorkItemTransition('discovery', 'clarifying', { actor, reason: 'g0_passed', gateSummary: summary('blocked') })).toMatchObject({ ok: false });
    expect(checkWorkItemTransition('discovery', 'clarifying', { actor, reason: 'g0_passed', gateSummary: summary('passed') })).toMatchObject({ ok: true });
  });
  it('`discovery_complete` (tiers without G0, older runs) stays unguarded', () => {
    expect(checkWorkItemTransition('discovery', 'clarifying', { actor, reason: 'discovery_complete' })).toMatchObject({ ok: true });
  });
});
