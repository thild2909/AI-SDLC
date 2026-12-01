/**
 * Mirror of the platform's self-approval rule (services/control-plane/platform/src/inbox/self-approval.ts) for UI hints:
 * the submitter may approve AI-drafted specs / plans (`spec:` / `plan:`) below T3 (platform default
 * MSN_SPEC_APPROVAL_INDEPENDENT_FROM); everything else they requested needs another person. The platform enforces it.
 */
const ORDER = ['T0', 'T1', 'T2', 'T3', 'T4'];
export const AI_AUTHORED_ACTION = /^(spec|plan):/;
export function requesterMayApprove(action: string, tier: string | null | undefined, independentFrom = 'T3'): boolean {
  if (!AI_AUTHORED_ACTION.test(action)) return false;
  const t = ORDER.indexOf(tier ?? 'T4');
  return t >= 0 && t < ORDER.indexOf(independentFrom);
}
