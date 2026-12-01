/** msn.guard.v1.GuardService client: ScanSecrets (output sanitisation) and CheckEgress (outbound URLs). */
import * as grpc from '@grpc/grpc-js';
import type { EgressChecker, SecretScanner } from '../core/ports.js';
import { GUARD_PROTO, serviceCtor, unary } from './proto.js';

export class GrpcGuardClient implements SecretScanner, EgressChecker {
  readonly client: grpc.Client;
  constructor(address: string, private readonly rules: string[], private readonly timeoutMs = 2_000, credentials = grpc.credentials.createInsecure()) {
    const Ctor = serviceCtor(GUARD_PROTO, 'msn.guard.v1.GuardService');
    this.client = new Ctor(address, credentials);
  }

  async scan(text: string, redact: boolean) {
    const r = await unary<{ text: string; redact: boolean; include_pii: boolean }, { findings: { kind: string }[]; redacted: string }>(
      this.client, 'ScanSecrets', { text, redact, include_pii: false }, this.timeoutMs);
    return { findings: r.findings ?? [], redacted: redact ? (r.redacted || text) : text };
  }

  async check(input: { method: string; url: string; resolvedIps: string[] }) {
    const r = await unary<{ rules: string[]; method: string; url: string; resolved_ips: string[]; vars: Record<string, string> }, { allowed: boolean; reason: string; matched_rule: string }>(
      this.client, 'CheckEgress', { rules: this.rules, method: input.method, url: input.url, resolved_ips: input.resolvedIps, vars: {} }, this.timeoutMs);
    return { allowed: !!r.allowed, reason: r.reason ?? '', ...(r.matched_rule ? { matchedRule: r.matched_rule } : {}) };
  }

  close(): void { this.client.close(); }
}
