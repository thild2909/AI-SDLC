/** Platform error taxonomy (docs/03 §12.3) + HTTP/gRPC mappings + RFC 9457 problem documents. */
import { ZodError } from 'zod';
import { ErrorCode, type ErrorCode as Code } from './contracts.js';

export const RETRYABLE_CODES: ReadonlySet<Code> = new Set(['TIMEOUT', 'UPSTREAM_TRANSIENT', 'UPSTREAM_BROKEN']);
/** Errors that must NEVER trigger a fallback (that would bypass authorization). */
export const NO_FALLBACK_CODES: ReadonlySet<Code> = new Set(['PERMISSION_DENIED', 'POLICY_DENY', 'NEED_LOGIN', 'CONSENT_REQUIRED', 'APPROVAL_REQUIRED', 'BAD_INPUT']);

export class PlatformError extends Error {
  constructor(public readonly code: Code, message: string, public readonly reason?: string, public readonly details?: unknown, public readonly hint?: string) {
    super(message);
    this.name = 'PlatformError';
  }
  get retryable() { return RETRYABLE_CODES.has(this.code); }
}
export const isPlatformError = (e: unknown, code?: Code): e is PlatformError => e instanceof PlatformError && (code === undefined || e.code === code);

export const HTTP_STATUS: Record<Code, number> = {
  BAD_INPUT: 400, NOT_FOUND: 404, PERMISSION_DENIED: 403, POLICY_DENY: 403, NEED_LOGIN: 401, BUSY: 409, CONFLICT: 409, STALE_FENCING_TOKEN: 409,
  APPROVAL_REQUIRED: 428, CONSENT_REQUIRED: 428, BLOCKED_SPEC: 422, RATE_LIMITED: 429, TIMEOUT: 504, UPSTREAM_TRANSIENT: 503, UPSTREAM_BROKEN: 502,
  BUDGET_EXHAUSTED: 409, PLATFORM_BLOCKED: 503, SANDBOX_NOT_ATTESTED: 503, INTERNAL: 500,
};

/** gRPC status codes (numeric, @grpc/grpc-js `status`). */
export const GRPC_STATUS: Record<Code, number> = {
  BAD_INPUT: 3, NOT_FOUND: 5, PERMISSION_DENIED: 7, POLICY_DENY: 7, NEED_LOGIN: 16, BUSY: 10, CONFLICT: 10, STALE_FENCING_TOKEN: 9,
  APPROVAL_REQUIRED: 9, CONSENT_REQUIRED: 9, BLOCKED_SPEC: 9, RATE_LIMITED: 8, TIMEOUT: 4, UPSTREAM_TRANSIENT: 14, UPSTREAM_BROKEN: 14,
  BUDGET_EXHAUSTED: 8, PLATFORM_BLOCKED: 14, SANDBOX_NOT_ATTESTED: 9, INTERNAL: 13,
};

/** Normalise anything thrown into a PlatformError (zod → BAD_INPUT, pg constraint codes → BAD_INPUT/BUSY). */
export function toPlatformError(e: unknown): PlatformError {
  if (e instanceof PlatformError) return e;
  if (e instanceof ZodError) return new PlatformError('BAD_INPUT', `validation failed: ${e.issues.map((i) => `${i.path.join('.') || '-'}: ${i.message}`).join('; ')}`, 'INVALID_INPUT', e.issues);
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === 'string') {
    if (code === '23505') return new PlatformError('BUSY', 'conflict: duplicate key', 'DUPLICATE');
    if (code === '23514' || code === '23503' || code === '23502' || code === '22P02') return new PlatformError('BAD_INPUT', `constraint violated: ${(e as Error).message}`, 'CONSTRAINT');
    if (code === '42501') return new PlatformError('PERMISSION_DENIED', `row level security: ${(e as Error).message}`, 'RLS');
    if (code === '40001' || code === '40P01') return new PlatformError('BUSY', 'serialization failure, retry', 'SERIALIZATION');
    if (ErrorCode.options.includes(code as Code)) return new PlatformError(code as Code, (e as Error).message);
  }
  return new PlatformError('INTERNAL', e instanceof Error ? e.message : String(e));
}

export interface Problem { type: string; title: string; status: number; detail: string; code: Code; reason?: string; instance?: string; requestId?: string; hint?: string; errors?: unknown }

export function toProblem(e: unknown, instance?: string, requestId?: string): Problem {
  const pe = toPlatformError(e);
  const status = HTTP_STATUS[pe.code] ?? 500;
  const detail = status >= 500 && pe.code === 'INTERNAL' ? 'internal error' : pe.message;
  return {
    type: `https://msn.ai/problems/${pe.code.toLowerCase().replace(/_/g, '-')}`, title: pe.code.replace(/_/g, ' ').toLowerCase(), status, detail, code: pe.code,
    ...(pe.reason ? { reason: pe.reason } : {}), ...(instance ? { instance } : {}), ...(requestId ? { requestId } : {}), ...(pe.hint ? { hint: pe.hint } : {}),
    ...(pe.details !== undefined && (pe.code === 'BAD_INPUT' || pe.reason === 'ORG_CHOICE_REQUIRED') ? { errors: pe.details } : {}),
  };
}
