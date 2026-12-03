/**
 * Evidence core (docs/03 §9): content addressing, "counts as passed", proof levels computed by code, unknown
 * lifecycle rules, coverage ledger and traceability. Pure functions (ported from aeip/packages/evidence).
 */
import {
  ArtifactRole, EvidenceInput, TIER_PROFILES, atLeast, compareProof,
  type AcceptanceCriterion, type Approval, type Evidence, type EvidenceInputLike, type EvidenceResult, type ProofLevel, type RiskTier, type Unknown,
} from '../common/contracts.js';
import { hashObject } from '../common/util.js';

export type BindingRole = ArtifactRole;
export const BINDING_ROLES = ArtifactRole.options;
export type StoredEvidence = Evidence & { lineageKey: string };
export const TargetKind = { AC: 'acceptance_criterion', TASK: 'task', WORK_ITEM: 'work_item', GATE: 'gate', RELEASE: 'release', CLAIM: 'claim' } as const;
/** AC binding target ids are spec-qualified so the same AC id in two specs never collides: `<specId>:<acId>`. */
export const qualifyAc = (specId: string, acId: string) => `${specId}:${acId}`;
export const unqualifyAc = (q: string) => (q.includes(':') ? q.slice(q.indexOf(':') + 1) : q);

export interface BindingRecord { tenantId: string; evidenceId: string; targetKind: string; targetId: string; role: BindingRole; boundAt: string; withdrawnAt?: string; withdrawnReason?: string }
export const isActiveBinding = (b: BindingRecord) => b.withdrawnAt === undefined;
export interface ArtifactRecord { tenantId: string; sha256: string; s3Key: string; sizeBytes: number; contentType?: string; objectLock: boolean; createdAt: string }
export interface CoverageEntry { tenantId: string; specId: string; specVersion: number; acId: string; method: string; outcome: EvidenceResult; evidenceId?: string; updatedAt: string }

// ------------------------------------------------------------------ hashing
export const DISPLAY_ONLY_FIELDS = ['summary'] as const;
export const normalizeEvidenceInput = (input: EvidenceInputLike): EvidenceInput => EvidenceInput.parse(input);
function hashable(input: EvidenceInput): Record<string, unknown> { const out: Record<string, unknown> = { ...input }; for (const f of DISPLAY_ONLY_FIELDS) delete out[f]; return out; }
export const computeEvidenceId = (input: EvidenceInputLike) => `ev_${hashObject(hashable(normalizeEvidenceInput(input)))}`;
/** Lineage = "the same check" (project, subject, operation, method, params): a re-run gets evidence_version + 1. */
export function computeLineageKey(input: EvidenceInputLike): string {
  const n = normalizeEvidenceInput(input);
  return `ln_${hashObject({ projectId: n.projectId, subject: n.subject, operation: n.operation, method: n.method, params: n.params })}`;
}
export function evidenceToInput(ev: Evidence): EvidenceInput {
  const { evidenceId: _i, evidenceVersion: _v, createdAt: _c, ...rest } = ev as Evidence & { lineageKey?: string };
  delete (rest as Record<string, unknown>).lineageKey;
  return normalizeEvidenceInput(rest);
}
export function verifyEvidence(ev: Evidence): { ok: boolean; expectedId: string; reasons: string[] } {
  let expectedId = '';
  try { expectedId = computeEvidenceId(evidenceToInput(ev)); } catch (e) { return { ok: false, expectedId, reasons: [`schema: ${(e as Error).message}`] }; }
  const reasons: string[] = [];
  if (expectedId !== ev.evidenceId) reasons.push(`content hash mismatch: stored ${ev.evidenceId}, computed ${expectedId}`);
  if (!Number.isInteger(ev.evidenceVersion) || ev.evidenceVersion < 1) reasons.push('evidence_version must be a positive integer');
  return { ok: reasons.length === 0, expectedId, reasons };
}

// ------------------------------------------------------------------ passes (docs/00 §4 inv. 3)
export type PassDisqualifier = 'not_passed' | 'inferred' | 'model_reasoning' | 'empty_run';
/** Why evidence may NOT be used as a pass: result must be exactly 'passed' (skipped/not_run/blocked/waived are not). */
export function passDisqualifiers(ev: Pick<Evidence, 'result' | 'confidence' | 'authority' | 'coverage'>): PassDisqualifier[] {
  const out: PassDisqualifier[] = [];
  if (ev.result !== 'passed') out.push('not_passed');
  if (ev.confidence === 'inferred') out.push('inferred');
  if (ev.authority === 'model_reasoning') out.push('model_reasoning');
  if (ev.coverage?.examined === 0) out.push('empty_run');
  return out;
}
export const countsAsPassed = (ev: Pick<Evidence, 'result' | 'confidence' | 'authority' | 'coverage'>) => passDisqualifiers(ev).length === 0;
export const isObservation = (ev: Pick<Evidence, 'result'>) => ev.result === 'passed' || ev.result === 'failed';

// ------------------------------------------------------------------ proof levels (docs/03 §3.4)
export const METHOD_PROOF_LEVEL: Readonly<Record<string, ProofLevel>> = Object.freeze({
  lint: 'P1', typecheck: 'P1', static_analysis: 'P1', static: 'P1', review: 'P1', manual_review: 'P1',
  secret_scan: 'P1', sast: 'P1', sca: 'P1', iac_scan: 'P1', dast: 'P1', security_scan: 'P1', architecture_rules: 'P1',
  unit_test: 'P2', unit: 'P2',
  // harness documentation check of one AC (docs:<AC>, docs-role tasks): the document exists, names the AC, is substantive
  docs_check: 'P2',
  integration_test: 'P3', integration: 'P3', api_test: 'P3', api: 'P3', e2e: 'P3', visual: 'P3', a11y: 'P3',
  telemetry: 'P4', canary: 'P4', production_smoke: 'P4',
});
export const maxProof = (a: ProofLevel, b: ProofLevel): ProofLevel => (compareProof(a, b) >= 0 ? a : b);
export const methodProofLevel = (method: string): ProofLevel => METHOD_PROOF_LEVEL[method] ?? 'P0';
/** Model reasoning / inferred confidence is an assertion (P0) — an LLM review never reaches P1. */
export function evidenceProofLevel(ev: Pick<Evidence, 'method' | 'result' | 'confidence' | 'authority' | 'coverage'>): ProofLevel {
  if (ev.authority === 'model_reasoning' || ev.confidence === 'inferred') return 'P0';
  if (!countsAsPassed(ev)) return 'P0';
  return methodProofLevel(ev.method);
}
export const PROVING_ROLES = new Set(['proof', 'verification']);
export const isCurrent = (ev: StoredEvidence, latest: Record<string, number>) => ev.evidenceVersion >= (latest[ev.lineageKey] ?? ev.evidenceVersion);
export type AcResult = 'passed' | 'failed' | 'insufficient_proof' | 'unexamined';
export interface AcProof { acId: string; result: AcResult; proofLevel: ProofLevel; requiredProofLevel: ProofLevel; evidenceIds: string[]; provingEvidenceIds: string[]; failingEvidenceIds: string[]; reasons: string[] }
export const requiredProofFor = (ac: Pick<AcceptanceCriterion, 'minProofLevel'>, tier?: RiskTier): ProofLevel => (tier ? maxProof(ac.minProofLevel, TIER_PROFILES[tier].minProofLevel) : ac.minProofLevel);

/** Per AC: max level among passed, current, actively-bound proof/verification evidence; any current failure / observed counterevidence fails it. */
export function computeAcProof(ac: Pick<AcceptanceCriterion, 'acId' | 'minProofLevel'>, ctx: { evidence: Map<string, StoredEvidence> | StoredEvidence[]; bindings: BindingRecord[]; latestVersions?: Record<string, number>; tier?: RiskTier; acTargetId?: string }): AcProof {
  const byId = ctx.evidence instanceof Map ? ctx.evidence : new Map(ctx.evidence.map((e) => [e.evidenceId, e]));
  const latest = ctx.latestVersions ?? {};
  const target = ctx.acTargetId ?? ac.acId;
  const required = requiredProofFor(ac, ctx.tier);
  const reasons: string[] = []; const evidenceIds: string[] = []; const proving: string[] = []; const failing: string[] = [];
  let level: ProofLevel = 'P0'; let sawProving = false;
  for (const b of ctx.bindings) {
    if (b.targetKind !== TargetKind.AC || b.targetId !== target || !isActiveBinding(b)) continue;
    const ev = byId.get(b.evidenceId);
    if (!ev) { reasons.push(`bound evidence ${b.evidenceId} not found`); continue; }
    if (!isCurrent(ev, latest)) continue;
    evidenceIds.push(ev.evidenceId);
    if (b.role === 'counterevidence') { if (isObservation(ev)) { failing.push(ev.evidenceId); reasons.push(`counterevidence ${ev.evidenceId} (${ev.method})`); } continue; }
    if (!PROVING_ROLES.has(b.role)) continue;
    sawProving = true;
    if (ev.result === 'failed') { failing.push(ev.evidenceId); reasons.push(`${ev.method} failed (${ev.evidenceId})`); continue; }
    const l = evidenceProofLevel(ev);
    if (l === 'P0') { reasons.push(`${ev.method} ${ev.result}/${ev.confidence}/${ev.authority} does not count as proof (${ev.evidenceId})`); continue; }
    proving.push(ev.evidenceId);
    level = maxProof(level, l);
  }
  let result: AcResult;
  if (failing.length) result = 'failed';
  else if (!sawProving) { result = 'unexamined'; reasons.push('no proof/verification evidence bound'); }
  else if (atLeast.proof(level, required) && proving.length > 0) result = 'passed';
  else { result = 'insufficient_proof'; reasons.push(`proof ${level} < required ${required}`); }
  return { acId: ac.acId, result, proofLevel: level, requiredProofLevel: required, evidenceIds, provingEvidenceIds: proving, failingEvidenceIds: failing, reasons };
}

// ------------------------------------------------------------------ unknowns (docs/03 §9.3)
const UNKNOWN_TRANSITIONS: Record<Unknown['status'], readonly Unknown['status'][]> = {
  open: ['investigating', 'blocked', 'contradicted', 'resolved'], investigating: ['open', 'blocked', 'contradicted', 'resolved'],
  blocked: ['open', 'investigating', 'contradicted', 'resolved'], contradicted: ['open', 'investigating', 'blocked', 'resolved'], resolved: ['contradicted'],
};
export const canTransitionUnknown = (from: Unknown['status'], to: Unknown['status']) => UNKNOWN_TRANSITIONS[from].includes(to);
/** Blocks Ready: any non-resolved unknown with severity ≥ medium. */
export const isBlockingUnknown = (u: Pick<Unknown, 'status' | 'severity'>) => u.status !== 'resolved' && u.severity !== 'low';

// ------------------------------------------------------------------ coverage ledger & traceability (docs/03 §4.3)
export type CoverageCell = EvidenceResult | 'unexamined';
export interface CoverageMatrix { specId: string; specVersion: number; methods: string[]; rows: { acId: string; cells: Record<string, CoverageCell>; declared: string[]; unexaminedDeclared: string[] }[]; declaredPassRatio: number }
const RANK: Record<EvidenceResult, number> = { failed: 5, passed: 4, blocked: 3, waived: 2, skipped: 1, not_run: 0 };

/** Ledger rows from current bound evidence; per (AC, method) any failure dominates, untrustworthy passes degrade to not_run. `acIds` are spec-qualified targets. */
export function deriveCoverage(p: { tenantId: string; specId: string; specVersion: number; acIds: string[]; evidence: StoredEvidence[]; bindings: BindingRecord[]; latestVersions?: Record<string, number>; now: Date }): CoverageEntry[] {
  const byId = new Map(p.evidence.map((e) => [e.evidenceId, e]));
  const acs = new Set(p.acIds);
  const best = new Map<string, { outcome: EvidenceResult; evidenceId: string }>();
  for (const b of p.bindings) {
    if (b.targetKind !== TargetKind.AC || !acs.has(b.targetId) || !isActiveBinding(b) || b.role === 'baseline') continue;
    const ev = byId.get(b.evidenceId);
    if (!ev || !isCurrent(ev, p.latestVersions ?? {})) continue;
    let outcome: EvidenceResult = ev.result;
    if (b.role === 'counterevidence') { if (isObservation(ev)) outcome = 'failed'; else continue; }
    else if (outcome === 'passed' && !countsAsPassed(ev)) outcome = 'not_run';
    const k = `${unqualifyAc(b.targetId)}|${ev.method}`;
    const prev = best.get(k);
    if (!prev || RANK[outcome] > RANK[prev.outcome] || (RANK[outcome] === RANK[prev.outcome] && ev.evidenceId < prev.evidenceId)) best.set(k, { outcome, evidenceId: ev.evidenceId });
  }
  return [...best.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => {
    const [acId, method] = k.split('|') as [string, string];
    return { tenantId: p.tenantId, specId: p.specId, specVersion: p.specVersion, acId, method, outcome: v.outcome, evidenceId: v.evidenceId, updatedAt: p.now.toISOString() };
  });
}

/** AC × method matrix; a cell without a ledger row is explicitly 'unexamined' (never "clean"). */
export function coverageMatrix(specId: string, specVersion: number, acs: Pick<AcceptanceCriterion, 'acId' | 'verificationMethods'>[], ledger: CoverageEntry[]): CoverageMatrix {
  const methods = new Set<string>();
  for (const ac of acs) for (const m of ac.verificationMethods) methods.add(m);
  for (const l of ledger) methods.add(l.method);
  const sorted = [...methods].sort();
  let declaredCells = 0; let declaredPassed = 0;
  const rows = acs.map((ac) => {
    const cells: Record<string, CoverageCell> = {};
    for (const m of sorted) cells[m] = ledger.find((l) => l.acId === ac.acId && l.method === m)?.outcome ?? 'unexamined';
    const declared = [...ac.verificationMethods];
    for (const m of declared) { declaredCells++; if (cells[m] === 'passed') declaredPassed++; }
    return { acId: ac.acId, cells, declared, unexaminedDeclared: declared.filter((m) => cells[m] === 'unexamined') };
  });
  return { specId, specVersion, methods: sorted, rows, declaredPassRatio: declaredCells ? declaredPassed / declaredCells : 0 };
}

export interface TraceabilityRow { acId: string; tasks: string[]; commits: string[]; tests: string[]; evidenceIds: string[]; approvals: string[]; releases: string[]; unexamined: boolean }
const TEST_METHODS = new Set(['unit_test', 'integration_test', 'api_test', 'e2e', 'visual', 'a11y', 'unit', 'integration', 'api']);
export function traceabilityMatrix(p: { acTargets: string[]; evidence: StoredEvidence[]; bindings: BindingRecord[]; approvals?: Approval[] }): TraceabilityRow[] {
  const byId = new Map(p.evidence.map((e) => [e.evidenceId, e]));
  const active = p.bindings.filter(isActiveBinding);
  return p.acTargets.map((target) => {
    const evIds = [...new Set(active.filter((b) => b.targetKind === TargetKind.AC && b.targetId === target).map((b) => b.evidenceId))].sort();
    const tasks = new Set<string>(); const releases = new Set<string>(); const commits = new Set<string>(); const tests = new Set<string>();
    for (const id of evIds) {
      for (const b of active) if (b.evidenceId === id) { if (b.targetKind === TargetKind.TASK) tasks.add(b.targetId); if (b.targetKind === TargetKind.RELEASE) releases.add(b.targetId); }
      const ev = byId.get(id);
      if (!ev) continue;
      if (ev.environment.commit) commits.add(ev.environment.commit);
      if (TEST_METHODS.has(ev.method)) tests.add(String(ev.params.testName ?? ev.params.testId ?? ev.params.testFile ?? ev.operation));
    }
    const acId = unqualifyAc(target);
    const approvals = (p.approvals ?? []).filter((a) => (a.taskId && tasks.has(a.taskId)) || a.action.includes(acId)).map((a) => a.approvalId).sort();
    return { acId, tasks: [...tasks].sort(), commits: [...commits].sort(), tests: [...tests].sort(), evidenceIds: evIds, approvals, releases: [...releases].sort(), unexamined: evIds.length === 0 };
  });
}
