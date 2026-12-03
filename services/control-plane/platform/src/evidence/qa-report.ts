/**
 * QA report + work-item QA sign-off gate GQ (SDLC stage 6 "Testing & QA", outputs: test execution report, bug
 * reports, QA sign-off). Pure & deterministic: the caller loads the latest plan's tasks with their latest task gate
 * results, the work item's findings and approvals.
 *
 * GQ passes when, for the integrated result of the work item:
 *  - every planned task (not cancelled) is completed and its latest task gates passed (G2 lint/typecheck, G3 per-AC
 *    proof, G4 security review, GD docs — per role, see taskGates);
 *  - the independent verifier task ran and passed — it re-runs every declared check of every task (merged
 *    `.msn/checks`), the tier's base checks (integration from T2) and the AC checks (`e2e:AC-x`, …) on the MERGED
 *    heads: the regression + integration run of the integrated result;
 *  - every acceptance criterion the plan covers is covered by a completed task whose G3 passed (tiers with G3);
 *  - no open / regressed critical or high finding (bug) remains on the work item;
 *  - T2+: a human (or the work item's autopilot) approved the `qa_signoff` approval;
 *  - when a result pull request exists (stage 5/7, evidence pr-evidence.ts): T2+ ≥ the tier's `minReviewers` human
 *    approvals on its CURRENT head and — every tier — nobody requests changes; CI of the head is not failing (pending ⇒
 *    `BLOCK CI pending`, the orchestrator waits). No PR (publisher / remote not configured) or no CI configured ⇒ not
 *    applicable, recorded in the report, never blocking. A merged PR needs nothing more.
 *    Requester mode ("Human as Requester", project-runs/autonomy.ts): PR code approval is a reversible technical
 *    decision — missing human approvals are satisfied by a POLICY approval when the verifier passed on the integrated
 *    result and the AI review passed (every task that requires G4 has it passing); "changes requested" and CI still apply.
 */
import { TIER_PROFILES, atLeast, type Approval, type Gate, type GateResult, type RiskTier } from '../common/contracts.js';
import { approvalValid, taskGates } from './gates.js';
import type { FindingRecord } from './findings.js';
import type { ResultPrEvidence } from './pr-evidence.js';

export const QA_SIGNOFF_ACTION = 'qa_signoff';
export interface QaTask { taskId: string; nodeId?: string; status: string; role?: string; title?: string; acceptanceRefs?: string[]; latestGates: Partial<Record<Gate, Pick<GateResult, 'status' | 'evidenceIds' | 'reasons' | 'waiverApprovalId'>>> }
export interface QaBug { id: string; source: 'finding' | 'gate' | 'coverage'; severity: string; title: string; taskId?: string; acceptanceRefs: string[]; status: string; detail?: string }
export interface QaReport {
  workItemId: string; tier: RiskTier; generatedAt: string; verdict: 'passed' | 'failed' | 'blocked';
  tasks: Array<{ taskId: string; role?: string; title?: string; status: string; gates: Array<{ gate: Gate; status: string }> }>;
  acceptance: Array<{ acId: string; coveredBy: string[]; proven: boolean }>;
  verifier: { taskId?: string; status: 'passed' | 'failed' | 'missing' | 'pending' };
  bugs: QaBug[]; signoff: { required: boolean; approvalId?: string; by?: string; decision?: string };
  pullRequest: QaPullRequest;
  totals: { tasks: number; completed: number; acceptance: number; proven: number; openBugs: number; blockingBugs: number };
  failures: string[]; blockers: string[]; evidenceIds: string[];
}

/** Result pull request part of the QA report (approvals before merge + CI evidence). */
export interface QaPullRequest {
  applicable: boolean; reason?: string; repo?: string; number?: number; url?: string; state?: string; headSha?: string; fetchedAt?: string;
  approvals: { status: 'satisfied' | 'missing' | 'changes_requested' | 'unavailable' | 'not_required' | 'not_applicable'; required: number; count: number; approvers: string[]; staleApprovers: string[]; changesRequestedBy: string[];
    /** Requester mode: the approvals are satisfied by the autonomy policy (AI review + verifier evidence), not by humans. */
    policy?: { rule: string; evidence: string[] } };
  ci: { status: 'passed' | 'failed' | 'pending' | 'not_configured' | 'unavailable' | 'not_applicable'; headSha?: string; checks: { name: string; state: string; url?: string }[]; error?: string };
  merged?: { sha: string; at: string; method: string };
}
/** Human PR approvals GQ requires on the result PR: the tier's minReviewers from T2, none below. */
export const requiredPrApprovals = (tier: RiskTier): number => (atLeast.risk(tier, 'T2') ? TIER_PROFILES[tier].minReviewers : 0);

/** Requester-mode policy approval of the result PR: eligible when the AI review and the verifier passed. */
export const PR_POLICY_RULE = 'requester_mode_ai_review_and_verifier';
interface PrPolicy { eligible: boolean; evidence: string[] }

function pullRequestPart(tier: RiskTier, pr: ResultPrEvidence | undefined, failures: string[], blockers: string[], evidence: Set<string>, policy?: PrPolicy): QaPullRequest {
  const required = requiredPrApprovals(tier);
  const none = { status: 'not_applicable' as const, required, count: 0, approvers: [], staleApprovers: [], changesRequestedBy: [] };
  if (!pr) return { applicable: false, reason: 'no result pull request (result publisher / remote not configured, or nothing pushed)', approvals: none, ci: { status: 'not_applicable', checks: [] } };
  const rv = pr.review; const ci = pr.ci; const m = pr.merge;
  const ref = rv ?? ci ?? m!;
  const label = `#${ref.number}`;
  for (const x of [rv, ci, m]) if (x) evidence.add(x.evidenceId);
  const merged = m ? { sha: m.sha, at: m.at, method: m.method } : undefined;
  const isMerged = !!m || rv?.state === 'merged';
  // approvals (T2+: minReviewers human approvals on the head; every tier: no "changes requested")
  let approvals: QaPullRequest['approvals'] = none;
  if (rv) {
    const base = { required, count: rv.approvals.length, approvers: rv.approvals, staleApprovers: rv.staleApprovals, changesRequestedBy: rv.changesRequested };
    if (rv.error) {
      approvals = { ...base, status: 'unavailable' };
      if (required > 0 && !isMerged) blockers.push(`pull request review status unavailable (${label}): ${rv.error}`);
    } else if (rv.changesRequested.length && !isMerged) {
      approvals = { ...base, status: 'changes_requested' };
      failures.push(`pull request ${label}: changes requested by ${rv.changesRequested.join(', ')}`);
    } else if (required === 0) approvals = { ...base, status: 'not_required' };
    else if (rv.approvals.length >= required || isMerged) approvals = { ...base, status: 'satisfied' };
    else if (policy?.eligible) approvals = { ...base, status: 'satisfied', policy: { rule: PR_POLICY_RULE, evidence: policy.evidence } };
    else {
      approvals = { ...base, status: 'missing' };
      blockers.push(`pull request approvals missing: ${rv.approvals.length}/${required} on ${label} (head ${rv.headSha.slice(0, 12)})${rv.staleApprovals.length ? `; stale (older head): ${rv.staleApprovals.join(', ')}` : ''}`);
    }
  }
  // CI of the PR head
  let ciPart: QaPullRequest['ci'] = { status: 'not_applicable', checks: [] };
  if (ci) {
    const checks = ci.checks.map((c) => ({ name: c.name, state: c.state, ...(c.url ? { url: c.url } : {}) }));
    const names = (s: string) => ci.checks.filter((c) => c.state === s).map((c) => c.name).slice(0, 5).join(', ');
    const sha = ci.headSha.slice(0, 12);
    if (ci.error) {
      ciPart = { status: 'unavailable', headSha: ci.headSha, checks, error: ci.error };
      if (!isMerged) blockers.push(`CI status unavailable (${label}): ${ci.error}`);
    } else if (ci.status === 'none') ciPart = { status: 'not_configured', headSha: ci.headSha, checks };
    else {
      ciPart = { status: ci.status, headSha: ci.headSha, checks };
      if (ci.status === 'failed' && !isMerged) failures.push(`CI failed on ${sha} (${label}): ${names('failed')}`);
      if (ci.status === 'pending' && !isMerged) blockers.push(`CI pending on ${sha} (${label}): ${names('pending')}`);
    }
  }
  return {
    applicable: true, repo: ref.repo, number: ref.number, url: ref.url, state: isMerged ? 'merged' : rv?.state ?? 'open', ...(rv?.headSha ? { headSha: rv.headSha } : ci?.headSha ? { headSha: ci.headSha } : {}),
    fetchedAt: [rv?.fetchedAt, ci?.fetchedAt].filter(Boolean).sort().pop() ?? ref.fetchedAt, approvals, ci: ciPart, ...(merged ? { merged } : {}),
  };
}

const gateOk = (r: QaTask['latestGates'][Gate] | undefined) => !!r && (r.status === 'passed' || (r.status === 'waived' && !!r.waiverApprovalId));
const blockingFinding = (f: FindingRecord) => (f.severity === 'critical' || f.severity === 'high') && (f.disposition === 'open' || f.verificationStatus === 'regressed');
const openFinding = (f: FindingRecord) => f.disposition === 'open' || f.verificationStatus === 'regressed';

export function buildQaReport(input: { workItemId: string; tier: RiskTier; tasks: QaTask[]; findings: FindingRecord[]; approvals: Approval[]; now: Date; pullRequest?: ResultPrEvidence;
  /** Requester mode: PR approvals may be satisfied by policy (AI review + verifier evidence). */
  autonomyMode?: 'supervised' | 'requester' }): QaReport {
  const { tier, now } = input;
  const failures: string[] = []; const blockers: string[] = []; const evidence = new Set<string>(); const bugs: QaBug[] = [];
  const active = input.tasks.filter((t) => t.status !== 'cancelled');
  if (!active.length) blockers.push('no planned tasks: nothing was built or verified');
  const tasks = active.map((t) => {
    const required = taskGates(tier, t.role, t.nodeId);
    if (t.status !== 'completed') blockers.push(`task ${t.taskId} is ${t.status}`);
    for (const g of required) {
      const r = t.latestGates[g];
      for (const id of r?.evidenceIds ?? []) evidence.add(id);
      if (!r) { blockers.push(`task ${t.taskId} gate ${g} not evaluated`); continue; }
      if (gateOk(r)) continue;
      (r.status === 'failed' ? failures : blockers).push(`task ${t.taskId} gate ${g} ${r.status}`);
      bugs.push({ id: `gate:${t.taskId}:${g}`, source: 'gate', severity: r.status === 'failed' ? 'high' : 'medium', title: `${g} ${r.status} on ${t.title ?? t.taskId}`, taskId: t.taskId, acceptanceRefs: t.acceptanceRefs ?? [], status: 'open', detail: (r.reasons ?? []).join('; ').slice(0, 2000) });
    }
    return { taskId: t.taskId, ...(t.role ? { role: t.role } : {}), ...(t.title ? { title: t.title } : {}), status: t.status, gates: required.map((g) => ({ gate: g, status: t.latestGates[g]?.status ?? 'not_run' })) };
  });

  // the verifier re-runs every declared check on the merged heads (regression + integration of the integrated result)
  const v = active.find((t) => t.role === 'verifier');
  const vStatus: QaReport['verifier']['status'] = !v ? 'missing' : v.status !== 'completed' ? 'pending' : taskGates(tier, 'verifier').every((g) => gateOk(v.latestGates[g])) ? 'passed' : 'failed';
  if (vStatus === 'missing') blockers.push('no independent verifier task: the integrated result was not re-tested');
  else if (vStatus === 'failed') failures.push(`verifier ${v!.taskId} did not pass its checks on the integrated result`);

  // acceptance coverage: every AC of the plan proven (G3) by a completed task — tiers that require G3
  const needsProof = taskGates(tier).includes('G3');
  const acIds = [...new Set(active.flatMap((t) => t.acceptanceRefs ?? []))].sort();
  const acceptance = acIds.map((acId) => {
    const coveredBy = active.filter((t) => (t.acceptanceRefs ?? []).includes(acId)).map((t) => t.taskId);
    const proven = active.some((t) => (t.acceptanceRefs ?? []).includes(acId) && t.status === 'completed' && (!needsProof || (taskGates(tier, t.role, t.nodeId).includes('G3') && gateOk(t.latestGates.G3))));
    if (!proven) {
      (needsProof ? blockers : []).push(`${acId} not proven by a completed task`);
      if (needsProof) bugs.push({ id: `coverage:${acId}`, source: 'coverage', severity: 'high', title: `${acId} has no passing proof`, acceptanceRefs: [acId], status: 'open' });
    }
    return { acId, coveredBy, proven };
  });

  // bugs (findings): open/regressed; critical/high block the sign-off
  for (const f of input.findings) {
    if (!openFinding(f)) continue;
    bugs.push({ id: f.findingId, source: 'finding', severity: f.severity, title: f.title, ...(f.taskId ? { taskId: f.taskId } : {}), acceptanceRefs: f.acceptanceRefs, status: f.verificationStatus === 'regressed' ? 'regressed' : f.disposition, detail: `${f.source}/${f.category}` });
    if (blockingFinding(f)) failures.push(`${f.severity} bug ${f.findingId} (${f.title}) is ${f.verificationStatus === 'regressed' ? 'regressed' : 'open'}`);
  }

  // QA sign-off (T2+): a human — or the autopilot acting for the creator — approves the report
  const required = atLeast.risk(tier, 'T2');
  const signoff = input.approvals.filter((a) => a.action === QA_SIGNOFF_ACTION || a.action.startsWith(`${QA_SIGNOFF_ACTION}:`)).pop();
  if (required && !approvalValid(signoff, now)) blockers.push(signoff?.decision === 'rejected' ? `QA sign-off rejected (${signoff.approvalId})` : `missing approved approval: ${QA_SIGNOFF_ACTION}`);

  // result pull request (stage 5/7): human approvals before merge + CI of the head
  let prPolicy: PrPolicy | undefined;
  if (input.autonomyMode === 'requester') {
    const reviewed = active.filter((t) => t.role !== 'verifier' && taskGates(tier, t.role, t.nodeId).includes('G4'));
    const aiReviewOk = reviewed.every((t) => t.status === 'completed' && gateOk(t.latestGates.G4));
    prPolicy = { eligible: vStatus === 'passed' && aiReviewOk,
      evidence: [...(v ? [`verifier ${v.taskId}: ${vStatus}`] : []), `AI review (G4) passing on ${reviewed.filter((t) => gateOk(t.latestGates.G4)).length}/${reviewed.length} task(s)`] };
  }
  const pullRequest = pullRequestPart(tier, input.pullRequest, failures, blockers, evidence, prPolicy);

  const verdict: QaReport['verdict'] = failures.length ? 'failed' : blockers.length ? 'blocked' : 'passed';
  const proven = acceptance.filter((a) => a.proven).length;
  return {
    workItemId: input.workItemId, tier, generatedAt: now.toISOString(), verdict, tasks, acceptance,
    verifier: { ...(v ? { taskId: v.taskId } : {}), status: vStatus }, bugs,
    pullRequest,
    signoff: { required, ...(signoff ? { approvalId: signoff.approvalId, decision: signoff.decision ?? 'pending', ...(signoff.approver ? { by: signoff.approver } : {}) } : {}) },
    totals: { tasks: tasks.length, completed: tasks.filter((t) => t.status === 'completed').length, acceptance: acceptance.length, proven, openBugs: bugs.filter((b) => b.source === 'finding').length, blockingBugs: input.findings.filter(blockingFinding).length },
    failures, blockers, evidenceIds: [...evidence].sort(),
  };
}

/** True when the only thing GQ still waits for is the human QA sign-off (the orchestrator then requests it). */
export const onlySignoffMissing = (r: QaReport) => r.failures.length === 0 && r.blockers.length > 0 && r.blockers.every((b) => b === `missing approved approval: ${QA_SIGNOFF_ACTION}`);
