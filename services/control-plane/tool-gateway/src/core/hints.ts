/** Per-error-code hints for agents (Agent Reach envelope: what to do / what NOT to do). */
import type { ErrorCode } from './errors.js';

export const AGENT_HINTS: Readonly<Record<ErrorCode, string>> = {
  TIMEOUT: 'The backend did not answer in time. Retry later or narrow the request; do not loop immediately.',
  UPSTREAM_TRANSIENT: 'Temporary upstream failure. The gateway already retried with backoff; try again later.',
  UPSTREAM_BROKEN: 'The backend is broken or paused by the circuit breaker. Use another capability or report the outage; do not hammer it.',
  PERMISSION_DENIED: 'You are not authorized for this resource. Do NOT try another tool, account or backend to get around it; ask a human for access.',
  POLICY_DENY: 'Blocked by policy. Do NOT rephrase, split or chain the action to bypass the policy; choose a different approach or escalate.',
  NEED_LOGIN: 'The source requires authentication. Do not scrape or use personal credentials; request a connector/credential via the inbox.',
  BAD_INPUT: 'The arguments are invalid. Fix them according to the tool input schema; retrying unchanged will fail again.',
  NOT_FOUND: 'The resource does not exist. Verify identifiers/paths; do not guess repeatedly.',
  RATE_LIMITED: 'Rate limited. Back off and retry later; never switch accounts or tokens to evade limits.',
  PLATFORM_BLOCKED: 'The platform blocked automated access. Do not attempt evasion (stealth browsers, proxies); use an approved API.',
  BUSY: 'Resource slots are exhausted. Wait and retry later, or reduce parallel calls.',
  CONFLICT: 'The target changed or the request conflicts with existing state (or an earlier attempt\'s outcome is unknown). Re-read the current state / call Reconcile before deciding.',
  CONSENT_REQUIRED: 'This action needs explicit user consent. Request it via the inbox and wait.',
  APPROVAL_REQUIRED: 'This action needs human approval. An approval request was raised; wait for the decision and retry with the approved policy_decision_id.',
  BUDGET_EXHAUSTED: 'The budget for this task is exhausted. Stop and summarize progress; ask for more budget.',
  SANDBOX_NOT_ATTESTED: 'The sandbox is not attested. Do not run side effects; wait for a fresh, attested sandbox.',
  STALE_FENCING_TOKEN: 'Your lease is stale; another worker owns this task. Stop working on it.',
  BLOCKED_SPEC: 'The spec is blocked by open questions. Resolve clarifications before continuing.',
  INTERNAL: 'Internal gateway/backend error. Report it; do not retry in a tight loop.',
};

export const hintFor = (code: ErrorCode): string => AGENT_HINTS[code];
