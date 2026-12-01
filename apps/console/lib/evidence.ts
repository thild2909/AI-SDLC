/**
 * Evidence explorer view-models (docs/03 §3.4, §9.4; docs/08 §6 coverage_ledger). Pure helpers.
 * Invariants surfaced in the UI: absent ledger cell = 'unexamined' (never clean); not_run/skipped are not passes.
 */
export const PROOF_LEVELS = ['P0', 'P1', 'P2', 'P3', 'P4'] as const;
export type Proof = (typeof PROOF_LEVELS)[number];
export const GATE_ORDER = ['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'GD'] as const;
export type GateId = (typeof GATE_ORDER)[number];

const rank = (p: string | null | undefined) => { const i = PROOF_LEVELS.indexOf((p ?? 'P0') as Proof); return i < 0 ? 0 : i; };

export type ProofCell = 'met' | 'gap' | 'beyond';
export interface ProofRow {
  acId: string; required: boolean; result: string; proofLevel: string; requiredProofLevel: string;
  cells: { level: Proof; state: ProofCell; isRequired: boolean }[];
  ok: boolean; evidenceCount: number; reasons: string[]; unknowns: string[];
}
export interface AcLike { id: string; required: boolean; result: string; proofLevel: string; requiredProofLevel: string; evidenceIds: readonly string[]; unknowns: readonly string[]; reasons: readonly string[] }

/**
 * AC × proof-level matrix. A level is `met` when the computed proof reaches it AND the AC actually has
 * proving evidence (P0 alone is an assertion, so an AC at P0 has no `met` cells); `gap` = needed but missing.
 */
export function buildProofMatrix(acs: readonly AcLike[]): { rows: ProofRow[]; passed: number; total: number } {
  const rows = acs.map((ac) => {
    const have = rank(ac.proofLevel); const need = rank(ac.requiredProofLevel);
    const proven = ac.result === 'passed' || have > 0;
    const cells = PROOF_LEVELS.map((level, i) => ({
      level,
      state: (proven && i <= have ? 'met' : i <= need ? 'gap' : 'beyond') as ProofCell,
      isRequired: i === need,
    }));
    return {
      acId: ac.id, required: ac.required, result: ac.result, proofLevel: ac.proofLevel, requiredProofLevel: ac.requiredProofLevel,
      cells, ok: ac.result === 'passed' && have >= need, evidenceCount: ac.evidenceIds.length, reasons: [...ac.reasons], unknowns: [...ac.unknowns],
    };
  });
  return { rows, passed: rows.filter((r) => r.ok).length, total: rows.length };
}

export interface GateLike { status: string; evidenceIds?: readonly string[]; proofLevel?: string | null; waiver?: { approvalId: string } | null; reasons?: readonly string[] }
export interface GateRow { gate: GateId; required: boolean; status: string; evidenceCount: number; proofLevel?: string; waiverApprovalId?: string; reasons: string[] }

/** All 8 gates in order; required gates with no result are `missing`, others `not_required`. */
export function buildGateRows(gates: Partial<Record<string, GateLike>>, requiredGates: readonly string[]): GateRow[] {
  const req = new Set(requiredGates);
  return GATE_ORDER.map((gate) => {
    const g = gates[gate];
    const row: GateRow = { gate, required: req.has(gate), status: g ? g.status : req.has(gate) ? 'missing' : 'not_required', evidenceCount: g?.evidenceIds?.length ?? 0, reasons: [...(g?.reasons ?? [])] };
    if (g?.proofLevel) row.proofLevel = g.proofLevel;
    if (g?.waiver?.approvalId) row.waiverApprovalId = g.waiver.approvalId;
    return row;
  });
}

export interface CoverageLike { methods: readonly string[]; rows: readonly { acId: string; cells: Partial<Record<string, string>>; declared: readonly string[] }[] }
export interface CoverageView {
  methods: string[];
  rows: { acId: string; cells: { method: string; outcome: string; declared: boolean }[] }[];
  unexamined: number; unexaminedDeclared: number; passedDeclared: number; declared: number;
}

/** Normalise the coverage ledger: any absent (AC, method) cell becomes `unexamined` explicitly. */
export function buildCoverageView(m: CoverageLike | null | undefined): CoverageView {
  if (!m) return { methods: [], rows: [], unexamined: 0, unexaminedDeclared: 0, passedDeclared: 0, declared: 0 };
  const methods = [...new Set([...m.methods, ...m.rows.flatMap((r) => r.declared)])].sort();
  let unexamined = 0; let unexaminedDeclared = 0; let passedDeclared = 0; let declared = 0;
  const rows = m.rows.map((r) => {
    const dec = new Set(r.declared);
    return {
      acId: r.acId,
      cells: methods.map((method) => {
        const outcome = r.cells[method] ?? 'unexamined';
        const isDec = dec.has(method);
        if (outcome === 'unexamined') { unexamined++; if (isDec) unexaminedDeclared++; }
        if (isDec) { declared++; if (outcome === 'passed') passedDeclared++; }
        return { method, outcome, declared: isDec };
      }),
    };
  });
  return { methods, rows, unexamined, unexaminedDeclared, passedDeclared, declared };
}

/** Results that must never be displayed as a pass. */
export const NOT_A_PASS = new Set(['skipped', 'not_run', 'blocked', 'unexamined', 'missing', 'insufficient_proof']);
export { statusTone } from './status';

/** Required gates per risk tier (docs/03 §3.1; mirrors platform `TIER_PROFILES[tier].requiredGates`). */
export const TIER_REQUIRED_GATES: Readonly<Record<string, readonly GateId[]>> = {
  T0: ['G2'],
  T1: ['G1', 'G2', 'G3'],
  T2: ['G1', 'G2', 'G3', 'G4', 'G5', 'GD'],
  T3: ['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'GD'],
  T4: ['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'GD'],
};
export const requiredGatesFor = (tier: string | null | undefined): readonly GateId[] => TIER_REQUIRED_GATES[tier ?? ''] ?? GATE_ORDER;

export const GATE_LABELS: Readonly<Record<GateId, string>> = {
  G0: 'Threat model / design', G1: 'Spec quality (replay)', G2: 'Build + static', G3: 'AC proof', G4: 'Security',
  G5: 'Review', G6: 'Production readiness', GD: 'Docs / entropy',
};

export interface UnknownLike { unknownId: string; question: string; severity: string; status: string }
/** Unknowns sorted blocking-first (non-resolved ≥ medium block Ready, docs/03 §9.3). */
export function sortUnknowns<T extends UnknownLike>(us: readonly T[]): (T & { blocking: boolean })[] {
  const sev: Record<string, number> = { high: 0, medium: 1, low: 2 };
  return us.map((u) => ({ ...u, blocking: u.status !== 'resolved' && u.severity !== 'low' }))
    .sort((a, b) => Number(b.blocking) - Number(a.blocking) || (sev[a.severity] ?? 3) - (sev[b.severity] ?? 3) || a.unknownId.localeCompare(b.unknownId));
}

export interface TraceRowLike { acId: string; tasks: readonly string[]; commits: readonly string[]; tests: readonly string[]; evidenceIds: readonly string[]; approvals: readonly string[]; releases: readonly string[]; unexamined: boolean }
/** Strip the spec qualifier (`<specId>:<acId>` → `<acId>`) for display. */
export const shortAcId = (target: string) => { const i = target.lastIndexOf(':'); return i >= 0 ? target.slice(i + 1) : target; };
export function traceabilitySummary(rows: readonly TraceRowLike[]): { total: number; unexamined: number; withTests: number; withApprovals: number } {
  return { total: rows.length, unexamined: rows.filter((r) => r.unexamined).length, withTests: rows.filter((r) => r.tests.length > 0).length, withApprovals: rows.filter((r) => r.approvals.length > 0).length };
}

// ---------------------------------------------------------------- proof chain (evidence explorer)
/** The links that prove one acceptance criterion, in the order the work flows. */
export const CHAIN_LINKS = [
  { key: 'tasks', label: 'Task' }, { key: 'commits', label: 'Commit' }, { key: 'tests', label: 'Test' },
  { key: 'evidenceIds', label: 'Evidence' }, { key: 'approvals', label: 'Approval' }, { key: 'releases', label: 'Release' },
] as const satisfies ReadonlyArray<{ key: keyof TraceRowLike; label: string }>;
export type ChainKey = (typeof CHAIN_LINKS)[number]['key'];
export interface ChainLink { key: ChainKey; label: string; items: readonly string[]; present: boolean }
export interface ProofChain { links: ChainLink[]; /** First missing link (where proof stops), null when complete. */ breaksAt: ChainKey | null; /** Links present up to the first gap. */ reach: number }

/** One AC's proof chain. `upTo` limits the links that are expected yet (e.g. no release before the work item ships). */
export function proofChain(row: TraceRowLike, upTo: ChainKey = 'releases'): ProofChain {
  const last = CHAIN_LINKS.findIndex((l) => l.key === upTo);
  const links = CHAIN_LINKS.map((l) => ({ key: l.key, label: l.label, items: row[l.key] as readonly string[], present: (row[l.key] as readonly string[]).length > 0 }));
  const gap = links.findIndex((l, i) => i <= last && !l.present);
  return { links, breaksAt: gap < 0 ? null : links[gap]!.key, reach: gap < 0 ? last + 1 : gap };
}

/** Which links can be expected at a work item status (approvals once awaiting approval, releases once releasing). */
export function expectedChainEnd(status: string): ChainKey {
  if (['releasing', 'done', 'rolled_back'].includes(status)) return 'releases';
  if (status === 'awaiting_approval') return 'approvals';
  return 'evidenceIds';
}

export interface ChainSummary { total: number; complete: number; unexamined: number; breaks: Partial<Record<ChainKey, number>> }
export function chainSummary(rows: readonly TraceRowLike[], upTo: ChainKey): ChainSummary {
  const breaks: Partial<Record<ChainKey, number>> = {};
  let complete = 0;
  for (const r of rows) {
    const c = proofChain(r, upTo);
    if (c.breaksAt) breaks[c.breaksAt] = (breaks[c.breaksAt] ?? 0) + 1; else complete += 1;
  }
  return { total: rows.length, complete, unexamined: rows.filter((r) => r.unexamined).length, breaks };
}
