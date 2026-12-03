/**
 * Gate evaluator G0–G6 + GD (docs/03 §9.1, §3.1 tier profiles) and the Evidence Bundle (§9.4). Pure & deterministic.
 * passed  : every requirement met by trustworthy, current, actively-bound evidence
 * failed  : something was observed to fail (failed evidence, counterevidence, open blocking finding)
 * blocked : evidence missing / skipped / not_run / blocked / insufficient, or an unknown ≥ medium is unresolved
 * waived  : not passed, BUT a valid approved, unexpired approval with action `waive:<gate>` exists
 * stale   : evidence versions moved after evaluation (set by staleness propagation)
 */
import { TIER_PROFILES, atLeast, compareProof, type AcceptanceCriterion, type Approval, type Gate, type GateResult, type ProofLevel, type RiskTier, type Unknown, type VerificationStatus } from '../common/contracts.js';
import { hashObject } from '../common/util.js';
import { PROVING_ROLES, computeAcProof, countsAsPassed, isActiveBinding, isBlockingUnknown, isCurrent, passDisqualifiers, type AcProof, type AcResult, type BindingRecord, type CoverageMatrix, type StoredEvidence } from './core.js';

export const L2_METHODS = ['lint', 'typecheck', 'static_analysis', 'secret_scan', 'architecture_rules'] as const;
export const L5_METHODS = ['sast', 'sca', 'secret_scan', 'iac_scan', 'dast', 'security_scan'] as const;
export const SPEC_METHODS = ['spec_completeness', 'ambiguity_check', 'spec_replay', 'ac_testability'] as const;
export const RELEASE_METHODS = ['smoke', 'rollback_readiness', 'migration_dry_run'] as const;
export const PRODUCTION_METHODS = ['telemetry', 'canary', 'production_smoke'] as const;
export const DOCS_METHODS = ['docs_render', 'docs_links', 'api_docs_sync', 'adr_sources'] as const;
/**
 * G0 = discovery sign-off (docs/03 §9.1, T3/T4). `discovery_brief` is recorded by the orchestrator for every sign-off
 * round (subject + binding = the work item, params = {tier} so a re-run brief supersedes the previous one): `passed`
 * only when the brief covers every topic the tier requires (no open gap), `blocked` otherwise.
 */
export const DISCOVERY_METHODS = ['discovery_brief', 'discovery_signoff'] as const;

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type FindingDisposition = 'open' | 'accepted' | 'false_positive' | 'duplicate' | 'risk_accepted' | 'fixed';
export interface SecurityFinding { findingId: string; severity: FindingSeverity; disposition: FindingDisposition; title?: string; riskAcceptanceApprovalId?: string; evidenceId?: string }
export interface GateRequirements { requiredMethods: string[]; watchedMethods: string[]; requiredApprovalActions: string[] }

/**
 * Methods that satisfy a required method. Producers name the same kind of check differently: the harness runs
 * `secrets_scan` / `static`, the Code Review Agent records `sast` (a static analysis of the change). Without these
 * equivalences G2 at T2+ waited for a method no producer emits.
 */
export const METHOD_EQUIVALENTS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  static_analysis: ['static_analysis', 'static', 'sast'],
  secret_scan: ['secret_scan', 'secrets_scan'],
  security_scan: ['security_scan', 'sast'],
});
export const methodsSatisfying = (required: string): readonly string[] => METHOD_EQUIVALENTS[required] ?? [required];
/**
 * Checks the harness may report as `not_applicable` (the repository has no such tool configured, e.g. no type checker
 * in a plain JS/Python repo). Only these, only from the harness (`system:harness`), and the gate result says so.
 */
export const NOT_APPLICABLE_METHODS: ReadonlySet<string> = new Set(['lint', 'typecheck']);
export const isNotApplicable = (e: StoredEvidence): boolean =>
  e.params.not_applicable === true && e.result === 'skipped' && e.producer.principal === 'system:harness' && e.authority === 'our_run';

export function defaultGateRequirements(gate: Gate, tier: RiskTier): GateRequirements {
  const t2 = atLeast.risk(tier, 'T2'); const t3 = atLeast.risk(tier, 'T3');
  switch (gate) {
    // G0 discovery sign-off: a current, ready discovery brief AND the human `discovery_signoff` approval (G0 checks below)
    case 'G0': return { requiredMethods: ['discovery_brief'], watchedMethods: [...DISCOVERY_METHODS], requiredApprovalActions: ['discovery_signoff'] };
    case 'G1': return { requiredMethods: ['spec_completeness', ...(t2 ? ['spec_replay'] : [])], watchedMethods: [...SPEC_METHODS], requiredApprovalActions: [] };
    case 'G2': return { requiredMethods: ['lint', 'typecheck', ...(t2 ? ['secret_scan'] : []), ...(t3 ? ['static_analysis'] : [])], watchedMethods: [...L2_METHODS], requiredApprovalActions: [] };
    case 'G3': return { requiredMethods: [], watchedMethods: [], requiredApprovalActions: [] };
    case 'G4': return { requiredMethods: ['sast', 'sca', 'secret_scan', ...(t3 ? ['iac_scan'] : [])], watchedMethods: [...L5_METHODS], requiredApprovalActions: [] };
    case 'G5': return { requiredMethods: ['smoke', ...(t3 ? ['rollback_readiness'] : [])], watchedMethods: [...RELEASE_METHODS], requiredApprovalActions: t3 ? ['release'] : [] };
    case 'G6': return { requiredMethods: [], watchedMethods: [...PRODUCTION_METHODS], requiredApprovalActions: [] };
    case 'GD': return { requiredMethods: ['docs_links', 'api_docs_sync'], watchedMethods: [...DOCS_METHODS], requiredApprovalActions: [] };
    // GQ is computed from the whole plan by EvidenceService (qa-report.ts); the engine only sees its approval
    case 'GQ': return { requiredMethods: [], watchedMethods: ['qa_report'], requiredApprovalActions: t2 ? ['qa_signoff'] : [] };
  }
}

export interface GateEvaluationInput {
  gateResultId: string; tenantId: string; taskId?: string; workItemId?: string; gate: Gate; tier: RiskTier;
  acceptanceCriteria: Pick<AcceptanceCriterion, 'acId' | 'minProofLevel' | 'verificationMethods'>[];
  /** maps an AC id to its binding target id (spec-qualified); identity by default */
  acTarget?: (acId: string) => string;
  evidence: StoredEvidence[]; bindings: BindingRecord[]; latestVersions?: Record<string, number>;
  unknowns?: Unknown[]; securityFindings?: SecurityFinding[]; approvals?: Approval[]; waiver?: { approvalId: string };
  spec?: { ambiguityScore?: number; blockingOpenQuestions?: number }; requirements?: Partial<GateRequirements>; now: Date;
  /** Work-item scoped G6 when the spec lives outside the platform: ACs were proven per task (G3); only production evidence is checked. */
  skipAcProof?: boolean;
}
export interface GateEvaluation { result: GateResult; acProofs: AcProof[] }

export const approvalValid = (a: Approval | undefined, now: Date): boolean => !!a && a.decision === 'approved' && new Date(a.expiresAt).getTime() > now.getTime();
export const waiverAction = (gate: Gate) => `waive:${gate}`;

export function evaluateGate(input: GateEvaluationInput): GateEvaluation {
  const { gate, tier, now } = input;
  const req = { ...defaultGateRequirements(gate, tier), ...(input.requirements ?? {}) };
  const latest = input.latestVersions ?? {};
  const target = input.acTarget ?? ((a: string) => a);
  const failures: string[] = []; const blockers: string[] = []; const notes: string[] = [];
  const activeProving = new Set(input.bindings.filter((b) => isActiveBinding(b) && PROVING_ROLES.has(b.role)).map((b) => b.evidenceId));
  const eligible = input.evidence.filter((e) => activeProving.has(e.evidenceId) && isCurrent(e, latest));
  const used = new Map<string, StoredEvidence>();

  const watched = new Set([...req.watchedMethods, ...req.requiredMethods.flatMap((m) => methodsSatisfying(m))]);
  for (const ev of eligible) {
    if (!watched.has(ev.method)) continue;
    used.set(ev.evidenceId, ev);
    if (ev.result === 'failed') failures.push(`${ev.method} failed (${ev.evidenceId})`);
  }
  for (const m of req.requiredMethods) {
    const accepted = methodsSatisfying(m);
    const cands = eligible.filter((e) => accepted.includes(e.method));
    if (cands.some((e) => countsAsPassed(e))) continue;
    const na = NOT_APPLICABLE_METHODS.has(m) ? cands.find(isNotApplicable) : undefined;
    if (na) { notes.push(`${m} not applicable: ${String(na.params.reason ?? 'no tool configured in the repository')} (${na.evidenceId})`); continue; }
    blockers.push(cands.length === 0 ? `missing evidence: ${m}${accepted.length > 1 ? ` (any of ${accepted.join('/')})` : ''}` : `${m} has no valid pass (${cands.map((e) => `${e.result}:${passDisqualifiers(e).join('+')}`).join(', ')})`);
  }
  const approvals = input.approvals ?? [];
  for (const action of req.requiredApprovalActions) {
    // `release` is satisfied by the work-item release approval the orchestrator requests (`release:<workItemId>`)
    const ok = approvals.some((a) => (a.action === action || a.action.startsWith(`${action}:`)) && approvalValid(a, now));
    const viaEvidence = gate === 'G0' && eligible.some((e) => e.method === 'discovery_signoff' && e.authority === 'human_review' && countsAsPassed(e));
    if (!ok && !viaEvidence) blockers.push(`missing approved approval: ${action}`);
  }
  let acProofs: AcProof[] = [];
  let proofLevel: ProofLevel | undefined;
  if (gate === 'G1') {
    if (input.acceptanceCriteria.length === 0) blockers.push('no acceptance criteria');
    for (const ac of input.acceptanceCriteria) if (!ac.verificationMethods?.length) blockers.push(`${ac.acId} has no declared verification method (not testable)`);
    const amb = input.spec?.ambiguityScore; const thr = TIER_PROFILES[tier].ambiguityThreshold;
    if (amb === undefined) blockers.push('ambiguity score not measured');
    else if (amb > thr) failures.push(`ambiguity ${amb} > threshold ${thr} for ${tier}`);
    if ((input.spec?.blockingOpenQuestions ?? 0) > 0) blockers.push(`${input.spec?.blockingOpenQuestions} blocking open question(s)`);
  }
  if (gate === 'G0') {
    // the open gaps of the latest brief are the actionable part of a blocked G0; a brief assessed for a LOWER tier
    // than the one evaluated did not cover that tier's required topics (risk tier raised after discovery)
    const briefs = eligible.filter((e) => e.method === 'discovery_brief').sort((x, z) => x.createdAt.localeCompare(z.createdAt));
    const brief = briefs[briefs.length - 1];
    if (brief) {
      const gaps = brief.limitations.filter((l) => l.code === 'DISCOVERY_GAP').map((l) => l.message);
      if (!countsAsPassed(brief) && gaps.length) blockers.push(`discovery gaps open: ${gaps.join('; ')}`);
      const briefTier = typeof brief.params.tier === 'string' ? brief.params.tier : '';
      if (/^T[0-4]$/.test(briefTier) && !atLeast.risk(briefTier as RiskTier, tier)) blockers.push(`discovery brief assessed for ${briefTier} < ${tier}: re-run discovery for the tier's required topics`);
    }
  }
  if (gate === 'G2' && failures.length === 0 && blockers.length === 0) proofLevel = 'P1';
  if ((gate === 'G3' || gate === 'G6') && input.skipAcProof) {
    if (gate === 'G3') blockers.push('G3 needs acceptance criteria (evaluate it per task)');
    else if (!eligible.filter((e) => (PRODUCTION_METHODS as readonly string[]).includes(e.method)).some((e) => countsAsPassed(e))) blockers.push('no passing production telemetry/canary/smoke evidence');
    else { for (const e of eligible) if ((PRODUCTION_METHODS as readonly string[]).includes(e.method)) used.set(e.evidenceId, e); proofLevel = 'P4'; }
  } else if (gate === 'G3' || gate === 'G6') {
    if (input.acceptanceCriteria.length === 0) blockers.push('no acceptance criteria');
    const byId = new Map(input.evidence.map((e) => [e.evidenceId, e]));
    acProofs = input.acceptanceCriteria.map((ac) => {
      const p = computeAcProof(ac, { evidence: byId, bindings: input.bindings, latestVersions: latest, tier, acTargetId: target(ac.acId) });
      if (gate === 'G6' && atLeast.risk(tier, 'T3') && p.result === 'passed' && !atLeast.proof(p.proofLevel, 'P4')) {
        return { ...p, result: 'insufficient_proof' as const, requiredProofLevel: 'P4' as const, reasons: [...p.reasons, `production proof ${p.proofLevel} < P4`] };
      }
      return p;
    });
    for (const p of acProofs) {
      for (const id of p.evidenceIds) { const e = byId.get(id); if (e) used.set(id, e); }
      if (p.result === 'failed') failures.push(`${p.acId}: ${p.reasons.join('; ')}`);
      else if (p.result !== 'passed') blockers.push(`${p.acId} ${p.result}: ${p.reasons.join('; ')}`);
    }
    if (acProofs.length) proofLevel = acProofs.map((p) => p.proofLevel).reduce((a, b) => (compareProof(a, b) <= 0 ? a : b));
    if (gate === 'G6' && !eligible.filter((e) => (PRODUCTION_METHODS as readonly string[]).includes(e.method)).some((e) => countsAsPassed(e))) blockers.push('no passing production telemetry/canary/smoke evidence');
  }
  if (gate === 'G4') {
    for (const f of input.securityFindings ?? []) {
      if (f.severity !== 'critical' && f.severity !== 'high') continue;
      if (['fixed', 'false_positive', 'duplicate'].includes(f.disposition)) continue;
      if (f.disposition === 'risk_accepted') {
        const ap = approvals.find((a) => a.approvalId === f.riskAcceptanceApprovalId);
        if (approvalValid(ap, now)) { notes.push(`finding ${f.findingId} risk-accepted by ${ap!.approvalId}`); continue; }
        failures.push(`${f.severity} finding ${f.findingId} risk_accepted without a valid approval`);
        continue;
      }
      failures.push(`${f.severity} security finding ${f.findingId} is ${f.disposition}`);
    }
  }
  for (const u of input.unknowns ?? []) if (isBlockingUnknown(u)) blockers.push(`unknown ${u.unknownId} (${u.severity}, ${u.status}) unresolved`);

  let status: GateResult['status'] = failures.length ? 'failed' : blockers.length ? 'blocked' : 'passed';
  let waiverApprovalId: string | undefined;
  if (status !== 'passed' && input.waiver) {
    const ap = approvals.find((a) => a.approvalId === input.waiver!.approvalId);
    if (!ap) notes.push(`waiver rejected: approval ${input.waiver.approvalId} not provided`);
    else if (ap.action !== waiverAction(gate)) notes.push(`waiver rejected: approval action '${ap.action}' ≠ '${waiverAction(gate)}'`);
    else if (!approvalValid(ap, now)) notes.push(`waiver rejected: approval ${ap.approvalId} is ${ap.decision ?? 'undecided'}${ap.decision === 'approved' ? ' but expired' : ''}`);
    else { status = 'waived'; waiverApprovalId = ap.approvalId; notes.push(`waived by approval ${ap.approvalId}`); }
  }
  const evidenceIds = [...used.keys()].sort();
  const evidenceVersions: Record<string, number> = {};
  for (const id of evidenceIds) evidenceVersions[id] = used.get(id)!.evidenceVersion;
  const result: GateResult = {
    gateResultId: input.gateResultId, tenantId: input.tenantId, gate, status, evidenceIds, evidenceVersions,
    reasons: [...failures.map((r) => `FAIL ${r}`), ...blockers.map((r) => `BLOCK ${r}`), ...notes], evaluatedAt: now.toISOString(),
    ...(input.taskId ? { taskId: input.taskId } : {}), ...(input.workItemId ? { workItemId: input.workItemId } : {}),
    ...(proofLevel ? { proofLevel } : {}), ...(waiverApprovalId ? { waiverApprovalId } : {}),
  };
  return { result, acProofs };
}

export const requiredGates = (tier: RiskTier): Gate[] => [...TIER_PROFILES[tier].requiredGates];
/** Work-item level gates (discovery, release, production); everything else is bound to each task (Go orchestrator TaskGates). */
const WORK_ITEM_LEVEL: ReadonlySet<Gate> = new Set(['G0', 'G5', 'G6', 'GQ']);
/**
 * Roles that cannot run checks (agents/roles/*.json: no test.run / lint.run / shell.exec) never produce G2 (lint/
 * typecheck) or G3 (per-AC proof) evidence, and they change no code — so the change review behind G4 (sast/sca/
 * secret_scan) and GD (docs_links/api_docs_sync) sees an empty diff (`empty_run`, never a pass). Requiring those gates
 * blocked e.g. the architect's contract task forever. Their output is proven by the implementing and verifier tasks
 * (same rule as the orchestrator's TaskGatesFor and the harness).
 */
export const READ_ONLY_ROLES: ReadonlySet<string> = new Set(['architect', 'ba', 'planner', 'product', 'designer', 'database', 'monitoring', 'compliance', 'test_planner', 'estimator', 'supervisor']);
export const READ_ONLY_SKIPPED_GATES: ReadonlySet<Gate> = new Set<Gate>(['G2', 'G3', 'G4', 'GD']);
/** Roles that run checks (G2/G3 apply) but commit no diff (fs.write / git.commit denied): G4/GD only ever see an empty run. */
export const NO_DIFF_ROLES: ReadonlySet<string> = new Set(['reviewer', 'security', 'verifier']);
export const NO_DIFF_SKIPPED_GATES: ReadonlySet<Gate> = new Set<Gate>(['G4', 'GD']);
/**
 * The design-stage threat model (planner node `T-threat*`, role security): it runs BEFORE any builder, so there is no
 * code to lint and no test that could prove the work item's acceptance criteria — G2/G3 blocked it forever (repair
 * loop → escalation) and every builder waiting on it with it. Like the other design tasks (contract, data model, UI
 * spec) it is bound to G1 only and reviewed by the requester's design approval; the post-implementation security
 * review (`T-secreview`) keeps the no-diff gates. Same rule as the orchestrator's PlanTaskGates.
 */
export const isThreatModelTask = (role?: string, nodeId?: string): boolean => role === 'security' && !!nodeId && nodeId.startsWith('T-threat');
/**
 * The docs role writes documents, not code: G2 (lint / typecheck), G4 (sast / sca / secret scan of code) and GD
 * (docs_links / api_docs_sync, no producer) never see anything to check. Its ACs are proven under G3 by the harness's
 * documentation checks (`docs:<AC>` → method docs_check, P2) and the requester reviews the documents (orchestrator
 * design review). Same rule as the orchestrator's RoleTaskGates.
 */
export const DOCS_ROLES: ReadonlySet<string> = new Set(['docs']);
export const DOCS_SKIPPED_GATES: ReadonlySet<Gate> = new Set<Gate>(['G2', 'G4', 'GD']);
/** Same rule as the orchestrator's PlanTaskGates; never empty (a role whose gates are all dropped is bound to G1). */
export const taskGates = (tier: RiskTier, role?: string, nodeId?: string): Gate[] => {
  const skipped = (role && READ_ONLY_ROLES.has(role)) || isThreatModelTask(role, nodeId) ? READ_ONLY_SKIPPED_GATES
    : role && NO_DIFF_ROLES.has(role) ? NO_DIFF_SKIPPED_GATES : role && DOCS_ROLES.has(role) ? DOCS_SKIPPED_GATES : null;
  const out = TIER_PROFILES[tier].requiredGates.filter((g) => !WORK_ITEM_LEVEL.has(g) && !(skipped && skipped.has(g)));
  return out.length ? out : ['G1'];
};
/** Work-item gates: G1 (spec ready) + discovery/release gates of the tier; GQ (QA sign-off) guards `awaiting_approval`, G6 always guards `done`. */
export const workItemGates = (tier: RiskTier): Gate[] => [...new Set<Gate>([...TIER_PROFILES[tier].requiredGates.filter((g) => g === 'G1' || WORK_ITEM_LEVEL.has(g)), 'GQ', 'G6'])];

/** A gate result is stale if relied-on evidence got a newer version, a binding was withdrawn, or new evidence was bound after evaluation. */
export function stalenessReasons(g: GateResult, ctx: { evidence: StoredEvidence[]; latestVersions: Record<string, number>; bindings: BindingRecord[]; targetKeys?: Set<string> }): string[] {
  const reasons: string[] = [];
  const at = new Date(g.evaluatedAt).getTime();
  const byId = new Map(ctx.evidence.map((e) => [e.evidenceId, e]));
  for (const [id, v] of Object.entries(g.evidenceVersions)) {
    const ev = byId.get(id);
    if (!ev) { reasons.push(`evidence ${id} no longer resolvable`); continue; }
    const latest = ctx.latestVersions[ev.lineageKey] ?? ev.evidenceVersion;
    if (latest > v) reasons.push(`evidence ${id} superseded: lineage now at v${latest} (gate used v${v})`);
  }
  const used = new Set(Object.keys(g.evidenceVersions));
  for (const b of ctx.bindings) {
    if (b.withdrawnAt && used.has(b.evidenceId) && new Date(b.withdrawnAt).getTime() > at) reasons.push(`binding ${b.evidenceId}→${b.targetKind}:${b.targetId} withdrawn after evaluation`);
    // New evidence makes a result stale only when it could change the verdict: anything for a gate that did not pass,
    // counterevidence, or a non-passing observation. Additional PASSING proof bound later (e.g. a verifier task
    // re-proving the same spec-qualified AC) cannot invalidate a passed gate.
    const nev = byId.get(b.evidenceId);
    const couldChange = g.status !== 'passed' || b.role === 'counterevidence' || !nev || nev.result !== 'passed';
    if (couldChange && ctx.targetKeys?.has(`${b.targetKind}:${b.targetId}`) && (PROVING_ROLES.has(b.role) || b.role === 'counterevidence') && !used.has(b.evidenceId) && new Date(b.boundAt).getTime() > at && isActiveBinding(b)) {
      reasons.push(`new evidence ${b.evidenceId} bound to ${b.targetKind}:${b.targetId} after evaluation`);
    }
  }
  return [...new Set(reasons)];
}

// ------------------------------------------------------------------ bundle (docs/03 §9.4)
export interface BundleAc { id: string; required: boolean; result: AcResult; proofLevel: ProofLevel; requiredProofLevel: ProofLevel; evidenceIds: string[]; unknowns: string[]; reasons: string[] }
export interface BundleGate { status: GateResult['status'] | 'missing'; evidenceIds: string[]; proofLevel?: ProofLevel; waiver?: { approvalId: string }; gateResultId?: string; reasons?: string[] }
export interface BundleRuntime { agent?: string; model?: string; adapterVersion?: string; harnessVersion?: string; contextDigest?: string }
export interface EvidenceBundle {
  taskId: string; specId?: string; specVersion: number; commitSha: string; tier: RiskTier;
  acceptanceCriteria: BundleAc[]; qualityGates: Partial<Record<Gate, BundleGate>>; coverageLedger?: CoverageMatrix; approvals: Approval[];
  knownLimitations: { evidenceId: string; code: string; message: string }[]; residualRisks: string[]; runtime: BundleRuntime;
  overallStatus: VerificationStatus; reasons: string[]; generatedAt: string; bundleHash: string;
}

/** `overallStatus` is 'verified' ONLY when every required AC passed, no unknown ≥ medium is open and every tier gate passed (or waived with a valid approval). */
export function buildEvidenceBundle(p: {
  taskId: string; specId?: string; specVersion: number; commitSha: string; tier: RiskTier;
  acceptanceCriteria: (Pick<AcceptanceCriterion, 'acId' | 'minProofLevel'> & { required?: boolean })[]; acTarget?: (acId: string) => string;
  evidence: StoredEvidence[]; bindings: BindingRecord[]; latestVersions?: Record<string, number>; unknowns: Unknown[]; gateResults: GateResult[];
  approvals?: Approval[]; coverageLedger?: CoverageMatrix; residualRisks?: string[]; runtime?: BundleRuntime; now: Date;
}): EvidenceBundle {
  const reasons: string[] = [];
  let anyFailed = false; let anyStale = false;
  const byId = new Map(p.evidence.map((e) => [e.evidenceId, e]));
  const approvals = p.approvals ?? [];
  const target = p.acTarget ?? ((a: string) => a);
  const acs: BundleAc[] = p.acceptanceCriteria.map((ac) => {
    const proof = computeAcProof(ac, { evidence: byId, bindings: p.bindings, ...(p.latestVersions ? { latestVersions: p.latestVersions } : {}), tier: p.tier, acTargetId: target(ac.acId) });
    const required = ac.required ?? true;
    const unknowns = p.unknowns.filter((u) => u.evidenceFor.some((id) => proof.evidenceIds.includes(id)) || u.evidenceAgainst.some((id) => proof.evidenceIds.includes(id)) || u.question.includes(ac.acId)).map((u) => u.unknownId);
    if (required && proof.result !== 'passed') { reasons.push(`${ac.acId} ${proof.result} (proof ${proof.proofLevel}, required ${proof.requiredProofLevel})`); if (proof.result === 'failed') anyFailed = true; }
    return { id: ac.acId, required, result: proof.result, proofLevel: proof.proofLevel, requiredProofLevel: proof.requiredProofLevel, evidenceIds: proof.evidenceIds, unknowns, reasons: proof.reasons };
  });
  if (p.acceptanceCriteria.length === 0) reasons.push('no acceptance criteria');
  for (const u of p.unknowns) if (isBlockingUnknown(u)) reasons.push(`unknown ${u.unknownId} (${u.severity}) ${u.status}`);
  const latestGate = new Map<Gate, GateResult>();
  for (const g of [...p.gateResults].sort((a, b) => a.evaluatedAt.localeCompare(b.evaluatedAt) || a.gateResultId.localeCompare(b.gateResultId))) latestGate.set(g.gate, g);
  const qualityGates: Partial<Record<Gate, BundleGate>> = {};
  for (const [gate, g] of latestGate) qualityGates[gate] = { status: g.status, evidenceIds: g.evidenceIds, gateResultId: g.gateResultId, reasons: g.reasons, ...(g.proofLevel ? { proofLevel: g.proofLevel } : {}), ...(g.waiverApprovalId ? { waiver: { approvalId: g.waiverApprovalId } } : {}) };
  for (const gate of TIER_PROFILES[p.tier].requiredGates) {
    const g = latestGate.get(gate);
    if (!g) { qualityGates[gate] = { status: 'missing', evidenceIds: [] }; reasons.push(`gate ${gate} not evaluated`); continue; }
    if (g.status === 'passed') continue;
    if (g.status === 'waived') { if (approvalValid(approvals.find((a) => a.approvalId === g.waiverApprovalId), p.now)) continue; reasons.push(`gate ${gate} waived without a valid approval in the bundle`); continue; }
    if (g.status === 'stale') anyStale = true;
    if (g.status === 'failed') anyFailed = true;
    reasons.push(`gate ${gate} ${g.status}`);
  }
  const knownLimitations: EvidenceBundle['knownLimitations'] = [];
  const cited = new Set([...acs.flatMap((a) => a.evidenceIds), ...Object.values(qualityGates).flatMap((g) => g?.evidenceIds ?? [])]);
  for (const id of [...cited].sort()) {
    const ev = byId.get(id);
    for (const l of ev?.limitations ?? []) knownLimitations.push({ evidenceId: id, code: l.code, message: l.message });
    if (ev?.coverage && ev.coverage.status !== 'complete') knownLimitations.push({ evidenceId: id, code: `COVERAGE_${ev.coverage.status.toUpperCase()}`, message: `examined ${ev.coverage.examined ?? '?'} of ${ev.coverage.total ?? '?'}` });
  }
  const overallStatus: VerificationStatus = reasons.length === 0 ? 'verified' : anyFailed ? 'failed' : anyStale ? 'stale' : 'unverified';
  const body = {
    taskId: p.taskId, ...(p.specId ? { specId: p.specId } : {}), specVersion: p.specVersion, commitSha: p.commitSha, tier: p.tier, acceptanceCriteria: acs, qualityGates,
    ...(p.coverageLedger ? { coverageLedger: p.coverageLedger } : {}), approvals, knownLimitations, residualRisks: p.residualRisks ?? [], runtime: p.runtime ?? {}, overallStatus, reasons, generatedAt: p.now.toISOString(),
  };
  return { ...body, bundleHash: hashObject({ ...body, generatedAt: undefined }) };
}
