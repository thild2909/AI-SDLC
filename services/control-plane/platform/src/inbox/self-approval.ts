/**
 * Who may approve a request they "requested" themselves.
 *
 * Stage-gate approvals (`spec:`, `plan:`, `design_review:`, `development_review:`, `qa_signoff:`, `release:`) are created
 * only by the orchestrator: their content is produced by the AI agents, and `requestedBy` merely records the human who submitted the work item. That human reviewing the AI's
 * draft is a genuine independent check of AI output, so the submitter may approve — up to a risk tier. From
 * `independentFromTier` on (default T3) segregation of duties applies: someone other than the submitter must approve
 * high-risk stages. Every other approval keeps the strict rule: the requester never approves their own request.
 */
import { atLeast, type RiskTier } from '../common/contracts.js';

/**
 * SDLC stage gates (orchestrator wil-stage-gates): the review of each stage's AI-produced deliverables — requirements
 * (spec), planning (plan), design (design_review), development (development_review), QA (qa_signoff), release
 * (release), discovery sign-off. The requester (the person who asked for the work) approves them, in Supervised and
 * Autonomous mode; the autopilot never decides them.
 */
export const STAGE_GATE_ACTION = /^(spec|plan|design_review|development_review|qa_signoff|release|discovery_signoff):/;
/** Approvals whose content is AI-drafted, so the submitter reviewing it is an independent check (= the stage gates). */
export const AI_AUTHORED_ACTION = STAGE_GATE_ACTION;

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
