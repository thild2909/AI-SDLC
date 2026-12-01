/**
 * Review approval rules (pure). Risk tier decides how many approvals a change set needs:
 *   T0–T1: one approval by a reviewer other than the author;
 *   T2   : one HUMAN approver (role approver | lead | admin);
 *   T3+  : TWO DISTINCT human approvers (2-person rule).
 * Always: the author can never approve their own change; an agent can never approve; only approvals on the CURRENT
 * revision count; an outstanding `request_changes` (a reviewer's latest decision) blocks approval.
 */
import { atLeast, type RiskTier } from '../common/contracts.js';
import { PlatformError } from '../common/errors.js';

export type ReviewDecisionKind = 'approve' | 'request_changes' | 'comment';
export type ReviewerKind = 'human' | 'agent';
export interface DecisionFact { reviewer: string; reviewerKind: ReviewerKind; reviewerRoles: string[]; decision: ReviewDecisionKind; revision: number; createdAt: string }
export interface ApprovalRequirement { approvals: number; humanApproverRole: boolean; twoPerson: boolean }
export interface ApprovalState {
  state: 'approved' | 'changes_requested' | 'pending';
  required: ApprovalRequirement; approvers: string[]; changesRequestedBy: string[]; missing: number; reasons: string[];
}

export const APPROVER_ROLES = ['approver', 'lead', 'admin', 'platform-admin'] as const;
export const isApproverRole = (roles: readonly string[]) => roles.some((r) => (APPROVER_ROLES as readonly string[]).includes(r));

export function approvalRequirement(tier: RiskTier): ApprovalRequirement {
  if (atLeast.risk(tier, 'T3')) return { approvals: 2, humanApproverRole: true, twoPerson: true };
  if (atLeast.risk(tier, 'T2')) return { approvals: 1, humanApproverRole: true, twoPerson: false };
  return { approvals: 1, humanApproverRole: false, twoPerson: false };
}

/** Normalises principal refs so `human:ann`, `user:ann` and `ann` compare equal (the author check must not be dodged by prefixes). */
export const principalKey = (ref: string) => ref.replace(/^(human|user|agent|github|service):/i, '').trim().toLowerCase();

/** Throws PERMISSION_DENIED when the decision is not allowed for this reviewer (checked before anything is written). */
export function assertMayDecide(p: { decision: ReviewDecisionKind; reviewer: string; reviewerKind: ReviewerKind; reviewerRoles: string[]; author: string; tier: RiskTier; status: string }): void {
  if (p.status === 'merged' || p.status === 'closed') throw new PlatformError('BAD_INPUT', `change set is ${p.status}; no further review decisions`, 'CHANGE_SET_CLOSED');
  if (p.decision !== 'approve') return;
  if (p.reviewerKind === 'agent') throw new PlatformError('PERMISSION_DENIED', 'an agent can never approve a change set', 'AGENT_CANNOT_APPROVE');
  if (principalKey(p.reviewer) === principalKey(p.author)) throw new PlatformError('PERMISSION_DENIED', 'the author cannot approve their own change', 'SELF_APPROVAL');
  if (approvalRequirement(p.tier).humanApproverRole && !isApproverRole(p.reviewerRoles)) {
    throw new PlatformError('PERMISSION_DENIED', `${p.tier} changes need an approver (role approver|lead|admin)`, 'APPROVER_ROLE_REQUIRED');
  }
}

/** Approval state from all decisions (latest per reviewer wins). */
export function evaluateApproval(p: { tier: RiskTier; author: string; currentRevision: number; decisions: DecisionFact[] }): ApprovalState {
  const required = approvalRequirement(p.tier);
  const latest = new Map<string, DecisionFact>();
  for (const d of [...p.decisions].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if (d.decision === 'comment') continue; // comments never change a reviewer's verdict
    latest.set(principalKey(d.reviewer), d);
  }
  const reasons: string[] = [];
  const approvers: string[] = []; const changesRequestedBy: string[] = [];
  for (const d of latest.values()) {
    if (d.decision === 'request_changes') { changesRequestedBy.push(d.reviewer); continue; }
    // defence in depth: rows that should never exist are ignored rather than counted
    if (d.reviewerKind !== 'human') { reasons.push(`ignored approval by agent ${d.reviewer}`); continue; }
    if (principalKey(d.reviewer) === principalKey(p.author)) { reasons.push(`ignored self-approval by ${d.reviewer}`); continue; }
    if (d.revision !== p.currentRevision) { reasons.push(`approval by ${d.reviewer} is for revision ${d.revision}, current is ${p.currentRevision}`); continue; }
    if (required.humanApproverRole && !isApproverRole(d.reviewerRoles)) { reasons.push(`approval by ${d.reviewer} lacks an approver role (${p.tier})`); continue; }
    approvers.push(d.reviewer);
  }
  const missing = Math.max(0, required.approvals - approvers.length);
  if (changesRequestedBy.length) reasons.push(`changes requested by ${changesRequestedBy.join(', ')}`);
  if (missing > 0) reasons.push(`${missing} more approval(s) needed (${p.tier}: ${required.approvals}${required.twoPerson ? ' distinct human approvers, 2-person rule' : required.humanApproverRole ? ' human approver' : ''})`);
  const state = changesRequestedBy.length ? 'changes_requested' : missing === 0 ? 'approved' : 'pending';
  return { state, required, approvers: approvers.sort(), changesRequestedBy: changesRequestedBy.sort(), missing, reasons };
}
