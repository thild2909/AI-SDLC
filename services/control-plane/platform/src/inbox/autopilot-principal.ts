/**
 * The autopilot principal — the ONE non-human principal allowed to answer / decide Inbox items.
 *
 * Inbox items are answered by humans only (InboxService.requireHuman). Autopilot (console Autonomous mode,
 * inbox/autopilot.ts) is the documented, narrow exception: a human explicitly enabled it on a work item and the
 * platform then decides that work item's items on their behalf. The exception cannot be claimed by API callers:
 *  - an autopilot principal exists only as an object minted by `mintAutopilotPrincipal` (registered in a module-private
 *    WeakSet); a look-alike `{ id: 'autopilot', kind: 'service' }` built from a token / request body is NOT one;
 *  - it is minted only by the autopilot decider (background sweep), never by REST / tRPC / gRPC handlers;
 *  - SE4 / two-person approvals stay human anyway (the decider never submits them).
 * Its principal ref is `autopilot:<onBehalfOf>` (e.g. `autopilot:user:ann`), so decisions are attributed to the
 * human who enabled autopilot and are always distinct from `requested_by` (approvals DB CHECK, migration 0029).
 */
import type { Principal } from '../common/tx.js';

const minted = new WeakMap<Principal, string>();

export const AUTOPILOT_ID = 'autopilot';

/** A fresh autopilot principal acting on behalf of `onBehalfOf` (principal ref of whoever enabled autopilot). */
export function mintAutopilotPrincipal(onBehalfOf: string): Principal {
  const p: Principal = Object.freeze({ id: AUTOPILOT_ID, kind: 'service' as const, roles: Object.freeze(['approver', 'member']) as unknown as string[] });
  minted.set(p, onBehalfOf);
  return p;
}

/** `onBehalfOf` when `p` is a genuine autopilot principal (minted here), else undefined. */
export const autopilotOnBehalfOf = (p: Principal): string | undefined => minted.get(p);
export const isAutopilotPrincipal = (p: Principal): boolean => minted.has(p);
/** Principal-ref prefix of every autopilot decision. */
export const AUTOPILOT_REF_PREFIX = 'autopilot:';
