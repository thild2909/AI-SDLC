/**
 * Who may approve a request they "requested" themselves.
 *
 * `spec:` / `plan:` approvals are created only by the orchestrator: their content is drafted by the AI (DraftSpec,
 * PlanWork), and `requestedBy` merely records the human who submitted the work item. That human reviewing the AI's
 * draft is a genuine independent check of AI output, so the submitter may approve — up to a risk tier. From
 * `independentFromTier` on (default T3) segregation of duties applies: someone other than the submitter must approve
 * high-risk specs / plans. Every other approval keeps the strict rule: the requester never approves their own request.
 */
import { atLeast, type RiskTier } from '../common/contracts.js';

export const AI_AUTHORED_ACTION = /^(spec|plan):/;

export interface SelfApprovalPolicy {
  /** First tier at which the submitter may NOT approve the AI-drafted spec / plan; 'off' = never required. */
  independentFromTier: RiskTier | 'off';
}
export const DEFAULT_SELF_APPROVAL_POLICY: SelfApprovalPolicy = { independentFromTier: 'T3' };

export function parseSelfApprovalPolicy(raw: string | undefined): SelfApprovalPolicy {
  const v = (raw ?? '').trim();
  if (v === 'off') return { independentFromTier: 'off' };
  if (/^T[0-4]$/.test(v)) return { independentFromTier: v as RiskTier };
  return DEFAULT_SELF_APPROVAL_POLICY;
}

/** True when the requester may approve this approval themselves. */
export function requesterMayApprove(action: string, tier: RiskTier | undefined, policy: SelfApprovalPolicy = DEFAULT_SELF_APPROVAL_POLICY): boolean {
  if (!AI_AUTHORED_ACTION.test(action)) return false;
  if (policy.independentFromTier === 'off') return true;
  return !atLeast.risk(tier ?? 'T4', policy.independentFromTier); // unknown tier: treat as high risk
}

export function selfApprovalMessage(action: string, tier: RiskTier | undefined, policy: SelfApprovalPolicy = DEFAULT_SELF_APPROVAL_POLICY): string {
  return AI_AUTHORED_ACTION.test(action) && policy.independentFromTier !== 'off'
    ? `${tier ?? 'this'} ${action.split(':')[0]} needs an approver other than the submitter (segregation of duties from ${policy.independentFromTier})`
    : 'the requester cannot approve their own request';
}
