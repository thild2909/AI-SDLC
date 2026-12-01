/**
 * Client of msn.guard.v1.GuardService (Rust): shell analysis, secret/PII scanning, egress matching.
 * The policy engine depends on the `GuardClient` interface; tests inject fakes.
 */
import * as grpc from '@grpc/grpc-js';
import { loadProtos, serviceCtor, unary } from '../grpc/proto.js';

export interface ShellSegment { argv: string[]; operator: string; category: string; flags: string[] }
export interface ShellAnalysis {
  parseOk: boolean; compound: boolean; segments: ShellSegment[];
  verdict: 'allow' | 'ask' | 'deny' | string; reasons: string[]; touchedPaths: string[]; sideEffectClass: string;
}
export interface SecretFinding { kind: string; start: number; end: number; preview: string }
export interface ScanResult { findings: SecretFinding[]; redacted: string }
export interface EgressDecision { allowed: boolean; reason: string; matchedRule: string }

export interface GuardClient {
  analyzeShell(req: { command: string; autonomy: string; protectedPaths: string[] }): Promise<ShellAnalysis>;
  scanSecrets(req: { text: string; redact: boolean; includePii: boolean }): Promise<ScanResult>;
  checkEgress(req: { rules: string[]; method: string; url: string; resolvedIps?: string[]; vars?: Record<string, string> }): Promise<EgressDecision>;
  close?(): void;
}

export class GrpcGuardClient implements GuardClient {
  private readonly client: grpc.Client;
  constructor(protoDir: string, addr: string, private readonly deadlineMs = 2000, credentials = grpc.credentials.createInsecure()) {
    const Ctor = serviceCtor(loadProtos(protoDir), 'msn.guard.v1.GuardService');
    this.client = new Ctor(addr, credentials);
  }
  async analyzeShell(req: { command: string; autonomy: string; protectedPaths: string[] }): Promise<ShellAnalysis> {
    const r = await unary<object, ShellAnalysis>(this.client, 'AnalyzeShell', { command: req.command, autonomy: req.autonomy, protectedPaths: req.protectedPaths }, this.deadlineMs);
    return { ...r, segments: r.segments ?? [], reasons: r.reasons ?? [], touchedPaths: r.touchedPaths ?? [] };
  }
  async scanSecrets(req: { text: string; redact: boolean; includePii: boolean }): Promise<ScanResult> {
    const r = await unary<object, ScanResult>(this.client, 'ScanSecrets', req, this.deadlineMs);
    return { findings: r.findings ?? [], redacted: r.redacted ?? '' };
  }
  async checkEgress(req: { rules: string[]; method: string; url: string; resolvedIps?: string[]; vars?: Record<string, string> }): Promise<EgressDecision> {
    return unary<object, EgressDecision>(this.client, 'CheckEgress', { rules: req.rules, method: req.method, url: req.url, resolvedIps: req.resolvedIps ?? [], vars: req.vars ?? {} }, this.deadlineMs);
  }
  close() { this.client.close(); }
}

/**
 * Deterministic in-process fake for tests (NOT a security control): splits on shell operators, flags
 * `rm -rf /`-style deletes and pipe-to-shell as deny, `$(...)`/backticks as ask; secrets via a few regexes.
 */
export class FakeGuardClient implements GuardClient {
  calls: Array<{ method: string; req: unknown }> = [];
  failWith?: Error;
  shellOverride?: (command: string) => ShellAnalysis | undefined;

  async analyzeShell(req: { command: string; autonomy: string; protectedPaths: string[] }): Promise<ShellAnalysis> {
    this.calls.push({ method: 'AnalyzeShell', req });
    if (this.failWith) throw this.failWith;
    const o = this.shellOverride?.(req.command);
    if (o) return o;
    if (/[`]|\$\(/.test(req.command) && /\$\($/.test(req.command)) return { parseOk: false, compound: false, segments: [], verdict: 'deny', reasons: ['unterminated substitution'], touchedPaths: [], sideEffectClass: 'SE0' };
    const parts = req.command.split(/(\s*(?:&&|\|\||;|\|)\s*)/).filter((s) => s.trim());
    const segments: ShellSegment[] = [];
    let op = '';
    for (const p of parts) {
      const t = p.trim();
      if (['&&', '||', ';', '|'].includes(t)) { op = t; continue; }
      const argv = t.split(/\s+/).map((a) => a.replace(/^['"]|['"]$/g, ''));
      const cmd = argv[0] ?? '';
      const category = cmd === 'rm' ? 'delete' : cmd === 'git' ? 'vcs' : ['sh', 'bash'].includes(cmd) ? 'interpreter' : 'generic';
      segments.push({ argv, operator: op, category, flags: argv.filter((a) => a.startsWith('-')) });
      op = '';
    }
    const reasons: string[] = [];
    let verdict: ShellAnalysis['verdict'] = 'allow';
    for (const s of segments) {
      if (s.argv[0] === 'rm' && s.flags.some((f) => /r/i.test(f)) && s.argv.some((a) => a === '/' || a === '~' || a === '/*')) { verdict = 'deny'; reasons.push('recursive delete of root/home'); }
      if (s.operator === '|' && s.category === 'interpreter') { verdict = 'deny'; reasons.push('pipe to interpreter'); }
    }
    if (verdict === 'allow' && /\$\(|`/.test(req.command)) { verdict = 'ask'; reasons.push('command substitution'); }
    const touched = segments.flatMap((s) => (['rm', 'mv', 'cp', 'tee', 'touch'].includes(s.argv[0] ?? '') ? s.argv.slice(1).filter((a) => !a.startsWith('-')) : []));
    for (const m of req.command.matchAll(/>{1,2}\s*([^\s;&|]+)/g)) touched.push(m[1]!);
    return { parseOk: true, compound: segments.length > 1, segments, verdict, reasons, touchedPaths: touched, sideEffectClass: touched.length ? 'SE2' : 'SE0' };
  }

  async scanSecrets(req: { text: string; redact: boolean; includePii: boolean }): Promise<ScanResult> {
    this.calls.push({ method: 'ScanSecrets', req });
    if (this.failWith) throw this.failWith;
    const rules: Array<[string, RegExp, boolean]> = [
      ['aws_access_key', /\bAKIA[0-9A-Z]{16}\b/g, false],
      ['github_token', /\bghp_[A-Za-z0-9]{30,}\b/g, false],
      ['private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, false],
      ['email', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, true],
    ];
    const findings: SecretFinding[] = [];
    let redacted = req.text;
    for (const [kind, re, pii] of rules) {
      if (pii && !req.includePii) continue;
      for (const m of req.text.matchAll(re)) findings.push({ kind, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, preview: `${m[0].slice(0, 4)}…` });
      if (req.redact) redacted = redacted.replace(re, `[REDACTED:${kind}]`);
    }
    return { findings, redacted: req.redact ? redacted : '' };
  }

  async checkEgress(req: { rules: string[]; method: string; url: string }): Promise<EgressDecision> {
    this.calls.push({ method: 'CheckEgress', req });
    if (this.failWith) throw this.failWith;
    let host = '';
    let path = '/';
    try { const u = new URL(req.url); host = u.hostname.toLowerCase(); path = u.pathname; } catch { return { allowed: false, reason: 'invalid url', matchedRule: '' }; }
    if (['169.254.169.254', 'metadata.google.internal'].includes(host)) return { allowed: false, reason: 'metadata endpoint', matchedRule: '' };
    for (const rule of req.rules) {
      const m = /^\s*(?:([A-Z,]+)\s+)?([^\s/]+)(\/\S*)?\s*$/.exec(rule);
      if (!m) continue;
      const methods = m[1]?.split(',');
      const hostRe = new RegExp(`^${m[2]!.toLowerCase().split('*').map((s) => s.replace(/[.+?^$()|[\]\\{}]/g, '\\$&')).join('[^.]+(?:\\.[^.]+)*')}$`);
      const prefix = (m[3] ?? '/**').replace(/\*\*.*$/, '').replace(/\{[^}]+\}.*$/, '');
      if (hostRe.test(host) && (!methods || methods.includes(req.method.toUpperCase())) && path.startsWith(prefix)) return { allowed: true, reason: 'matched', matchedRule: rule };
    }
    return { allowed: false, reason: 'not in allowlist', matchedRule: '' };
  }
}
