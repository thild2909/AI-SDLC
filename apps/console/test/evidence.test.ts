import { describe, expect, it } from 'vitest';
import { buildCoverageView, buildGateRows, buildProofMatrix, statusTone } from '../lib/evidence';
import { chainSummary, expectedChainEnd, proofChain } from '../lib/evidence';

const ac = (id: string, result: string, proofLevel: string, requiredProofLevel: string) => ({ id, required: true, result, proofLevel, requiredProofLevel, evidenceIds: ['ev_1'], unknowns: [], reasons: [] });

describe('AC × proof level matrix', () => {
  it('marks met levels up to the computed proof and gaps up to the required level', () => {
    const m = buildProofMatrix([ac('AC-1', 'passed', 'P3', 'P2'), ac('AC-2', 'insufficient_proof', 'P1', 'P3')]);
    expect(m.rows[0]!.cells.map((c) => c.state)).toEqual(['met', 'met', 'met', 'met', 'beyond']);
    expect(m.rows[0]!.cells.find((c) => c.isRequired)!.level).toBe('P2');
    expect(m.rows[1]!.cells.map((c) => c.state)).toEqual(['met', 'met', 'gap', 'gap', 'beyond']);
    expect(m).toMatchObject({ passed: 1, total: 2 });
  });
  it('an unexamined AC at P0 shows no met cell (assertion is not proof)', () => {
    const m = buildProofMatrix([ac('AC-3', 'unexamined', 'P0', 'P2')]);
    expect(m.rows[0]!.cells.map((c) => c.state)).toEqual(['gap', 'gap', 'gap', 'beyond', 'beyond']);
    expect(m.rows[0]!.ok).toBe(false);
  });
  it('a failed AC is never ok even with a high proof level', () => {
    expect(buildProofMatrix([ac('AC-4', 'failed', 'P3', 'P2')]).rows[0]!.ok).toBe(false);
  });
});

describe('gate rows', () => {
  it('lists G0–G6 + GD; required-but-absent is missing', () => {
    const rows = buildGateRows({ G2: { status: 'passed', evidenceIds: ['a', 'b'], proofLevel: 'P1' }, G3: { status: 'waived', waiver: { approvalId: 'ap_1' } } }, ['G1', 'G2', 'G3']);
    expect(rows.map((r) => r.gate)).toEqual(['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'GD']);
    expect(rows.map((r) => r.status)).toEqual(['not_required', 'missing', 'passed', 'waived', 'not_required', 'not_required', 'not_required', 'not_required']);
    expect(rows[2]).toMatchObject({ evidenceCount: 2, proofLevel: 'P1' });
    expect(rows[3]!.waiverApprovalId).toBe('ap_1');
  });
});

describe('coverage ledger view', () => {
  it('fills absent cells with unexamined and counts declared gaps', () => {
    const v = buildCoverageView({
      methods: ['unit_test'],
      rows: [
        { acId: 'AC-1', cells: { unit_test: 'passed' }, declared: ['unit_test', 'e2e'] },
        { acId: 'AC-2', cells: { unit_test: 'not_run' }, declared: ['unit_test'] },
      ],
    });
    expect(v.methods).toEqual(['e2e', 'unit_test']);
    expect(v.rows[0]!.cells).toEqual([{ method: 'e2e', outcome: 'unexamined', declared: true }, { method: 'unit_test', outcome: 'passed', declared: true }]);
    expect(v.rows[1]!.cells[0]).toEqual({ method: 'e2e', outcome: 'unexamined', declared: false });
    expect(v).toMatchObject({ unexamined: 2, unexaminedDeclared: 1, declared: 3, passedDeclared: 1 });
  });
  it('null ledger → empty view', () => {
    expect(buildCoverageView(null).rows).toEqual([]);
  });
  it('not_run / skipped never get the ok tone', () => {
    for (const s of ['not_run', 'skipped', 'unexamined', 'missing', 'blocked']) expect(statusTone(s)).not.toBe('ok');
    expect(statusTone('passed')).toBe('ok');
  });
});

describe('proof chain', () => {
  const row = (o: Partial<Record<'tasks' | 'commits' | 'tests' | 'evidenceIds' | 'approvals' | 'releases', string[]>>, unexamined = false) =>
    ({ acId: 's:AC-1', tasks: [], commits: [], tests: [], evidenceIds: [], approvals: [], releases: [], unexamined, ...o });
  it('breaks at the first missing link, within what is expected yet', () => {
    const r = row({ tasks: ['t1'], commits: ['abc'] });
    expect(proofChain(r, 'evidenceIds')).toMatchObject({ breaksAt: 'tests', reach: 2 });
    const full = row({ tasks: ['t'], commits: ['c'], tests: ['x'], evidenceIds: ['e'] });
    expect(proofChain(full, 'evidenceIds')).toMatchObject({ breaksAt: null, reach: 4 });
    expect(proofChain(full, 'releases').breaksAt).toBe('approvals');
  });
  it('expected end follows the work item stage', () => {
    expect(expectedChainEnd('in_progress')).toBe('evidenceIds');
    expect(expectedChainEnd('awaiting_approval')).toBe('approvals');
    expect(expectedChainEnd('done')).toBe('releases');
  });
  it('summary counts complete chains, breaks and unexamined ACs', () => {
    const s = chainSummary([
      row({ tasks: ['t'], commits: ['c'], tests: ['x'], evidenceIds: ['e'] }),
      row({ tasks: ['t'] }, true),
      row({}, true),
    ], 'evidenceIds');
    expect(s).toEqual({ total: 3, complete: 1, unexamined: 2, breaks: { commits: 1, tasks: 1 } });
  });
});
