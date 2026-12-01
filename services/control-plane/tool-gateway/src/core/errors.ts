/**
 * Error taxonomy of the Tool Gateway (docs/03 §12.3, Agent Reach AR2). Names mirror msn.common.v1.ErrorCode without
 * the `ERROR_CODE_` prefix; the gRPC layer maps between the two.
 */
export const ERROR_CODES = [
  'TIMEOUT', 'UPSTREAM_TRANSIENT', 'UPSTREAM_BROKEN',
  'PERMISSION_DENIED', 'POLICY_DENY', 'NEED_LOGIN', 'BAD_INPUT', 'NOT_FOUND', 'RATE_LIMITED', 'PLATFORM_BLOCKED', 'BUSY', 'CONFLICT',
  'CONSENT_REQUIRED', 'APPROVAL_REQUIRED',
  'BUDGET_EXHAUSTED', 'SANDBOX_NOT_ATTESTED', 'STALE_FENCING_TOKEN', 'BLOCKED_SPEC', 'INTERNAL',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const isErrorCode = (v: unknown): v is ErrorCode => typeof v === 'string' && (ERROR_CODES as readonly string[]).includes(v);

/** Codes a ToolSpec may opt into retrying (backoff + jitter). */
export const RETRYABLE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['TIMEOUT', 'UPSTREAM_TRANSIENT', 'UPSTREAM_BROKEN']);

/** FINAL codes (docs/03 §12.3): stop the backend chain and return the hint to the agent. */
export const FINAL_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'PERMISSION_DENIED', 'POLICY_DENY', 'NEED_LOGIN', 'BAD_INPUT', 'NOT_FOUND', 'RATE_LIMITED', 'PLATFORM_BLOCKED', 'BUSY',
]);

/**
 * Codes that must NEVER fall back to another backend: falling back would route around an authorization,
 * login, consent or input decision (docs/00 §4 "permission denied never falls back").
 */
export const NO_FALLBACK_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  'PERMISSION_DENIED', 'POLICY_DENY', 'NEED_LOGIN', 'CONSENT_REQUIRED', 'APPROVAL_REQUIRED', 'BAD_INPUT',
]);

/**
 * Only these codes may move the chain to the next backend ("fallback only when every error is transient", AR1).
 * Everything else (FINAL, NO_FALLBACK, CONFLICT, harness codes) stops the chain.
 */
export const FALLBACK_ELIGIBLE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['TIMEOUT', 'UPSTREAM_TRANSIENT', 'UPSTREAM_BROKEN', 'INTERNAL']);

export class GatewayError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly hint?: string) {
    super(message);
    this.name = 'GatewayError';
  }
  get retryable(): boolean { return RETRYABLE_CODES.has(this.code); }
}

/** Credentials never leak through error messages or tool output (Agent Reach: "message filtered"). */
export function sanitizeMessage(msg: string, max = 2000): string {
  return msg
    .replace(/(:\/\/[^:/\s@]+:)[^@\s]+@/g, '$1***@')
    .replace(/\b(Bearer|token|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***')
    .replace(/\b((?:api[_-]?key|token|secret|password|passwd|access[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?)[^\s"'&,;]+/gi, '$1***')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,})\b/g, '***')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '***PRIVATE KEY***')
    .slice(0, max);
}

/** Classify anything thrown by a backend. Unknown throws are INTERNAL. */
export function classifyError(e: unknown): { code: ErrorCode; message: string } {
  if (e instanceof GatewayError) return { code: e.code, message: sanitizeMessage(e.message) };
  const maybe = (e as { code?: unknown } | null)?.code;
  if (isErrorCode(maybe)) return { code: maybe, message: sanitizeMessage(String((e as Error).message ?? maybe)) };
  if (e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError')) return { code: 'TIMEOUT', message: sanitizeMessage(e.message) };
  return { code: 'INTERNAL', message: sanitizeMessage(e instanceof Error ? e.message : String(e)) };
}
