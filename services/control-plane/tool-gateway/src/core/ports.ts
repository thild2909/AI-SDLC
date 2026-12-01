/** Ports to other services (implemented over gRPC in src/clients, faked in tests). */
import { sanitizeMessage } from './errors.js';
import type { ToolCallContext, ToolSpec } from './types.js';

// ---------------------------------------------------------------- policy (msn.platform.v1.PolicyService)
export type PolicyVerdict = 'allow' | 'ask' | 'deny' | 'transform';
/**
 * TOOL_CALL: before execution (fail-closed). TOOL_RESULT: a result flagged by the prompt-injection screen; `screening`
 * carries the findings summary (no raw content) so the PDP can ask/deny per risk tier.
 */
export interface ToolPolicyRequest {
  phase: 'TOOL_CALL' | 'TOOL_RESULT'; tool: ToolSpec; args: Record<string, unknown>; ctx: ToolCallContext;
  screening?: { score: number; severity: string; findings: Array<{ kind: string; severity: string; path: string }> };
}
export interface ToolPolicyResult {
  verdict: PolicyVerdict;
  reason: string;
  decisionId?: string;
  /** For 'transform': rewritten args. */
  args?: Record<string, unknown>;
}
/** Policy enforcement point. Errors are treated as DENY (TOOL_CALL is fail-closed). */
export interface PolicyEnforcer { evaluate(req: ToolPolicyRequest): Promise<ToolPolicyResult> }

/**
 * Validates + consumes a single-use `policy_decision_id` the harness obtained earlier (an allow, or an ask approved
 * by a human). Returns ok only once per decision id, and only for the tool/capability it was issued for.
 */
export interface PolicyTokenVerifier {
  consume(input: { tenantId: string; decisionId: string; toolId: string; capability: string; taskId?: string }): Promise<{ ok: boolean; reason: string }>;
}

// ---------------------------------------------------------------- events (msn.platform.v1.EventService)
export interface GatewayEvent {
  eventType: string; tenantId: string; actor: string; payload: Record<string, unknown>;
  projectId?: string; taskId?: string; correlationId?: string; idempotencyKey?: string;
}
/** Appends audit events to the platform event log. Best effort: failures are warnings, never change a result. */
export interface GatewayEventSink { emit(e: GatewayEvent): Promise<void> }

// ---------------------------------------------------------------- guard (msn.guard.v1.GuardService)
export interface SecretScanner {
  /** Redact secrets/PII in text. */
  scan(text: string, redact: boolean): Promise<{ findings: { kind: string }[]; redacted: string }>;
}
export interface EgressChecker {
  check(input: { method: string; url: string; resolvedIps: string[] }): Promise<{ allowed: boolean; reason: string; matchedRule?: string }>;
}

/** Local regex scrubber: used when the guard is unavailable (defence in depth, never the only control). */
export const localScanner: SecretScanner = {
  async scan(text, redact) {
    const redacted = sanitizeMessage(text, Number.MAX_SAFE_INTEGER);
    return { findings: redacted === text ? [] : [{ kind: 'local_regex' }], redacted: redact ? redacted : text };
  },
};

/**
 * Redact every string inside tool output. One scan over the serialised items decides whether anything needs
 * redaction; only then are individual string leaves redacted (keeps structure intact, avoids N RPCs in the common case).
 */
export async function redactDeep<T>(value: T, scanner: SecretScanner, onError?: (e: unknown) => void): Promise<{ value: T; findings: number }> {
  const run = async (s: SecretScanner): Promise<{ value: T; findings: number }> => {
    const whole = await s.scan(JSON.stringify(value) ?? '', false);
    if (!whole.findings.length) return { value, findings: 0 };
    let findings = 0;
    const walk = async (v: unknown, depth: number): Promise<unknown> => {
      if (depth > 32) return v;
      if (typeof v === 'string') {
        if (v.length < 8) return v;
        const r = await s.scan(v, true);
        findings += r.findings.length;
        return r.findings.length ? r.redacted : v;
      }
      if (Array.isArray(v)) { const out = []; for (const x of v) out.push(await walk(x, depth + 1)); return out; }
      if (v && typeof v === 'object') {
        const o: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(v)) o[k] = await walk(x, depth + 1);
        return o;
      }
      return v;
    };
    const out = (await walk(value, 0)) as T;
    return { value: out, findings: Math.max(findings, whole.findings.length) };
  };
  try {
    return await run(scanner);
  } catch (e) {
    onError?.(e);
    return run(localScanner);
  }
}
