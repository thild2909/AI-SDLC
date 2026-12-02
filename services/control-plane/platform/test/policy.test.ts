import { describe, expect, it } from 'vitest';
import { FakeGuardClient, type ShellAnalysis } from '../src/clients/guard.client.js';
import { NO_FALLBACK_CODES, PlatformError } from '../src/common/errors.js';
import { hashObject } from '../src/common/util.js';
import { buildBundle, defaultSettings } from '../src/policy/bundle.js';
import { classifyGit } from '../src/policy/builtins.js';
import { InMemoryDecisionLog } from '../src/policy/decision-log.js';
import { PolicyEngine } from '../src/policy/engine.js';
import { InMemoryPolicySettingsStore, PolicyService } from '../src/policy/policy.service.js';
import { InMemoryPolicyStateStore } from '../src/policy/state.js';
import type { Policy, PolicyContext } from '../src/policy/types.js';

function engine(extra: Policy[] = [], guard = new FakeGuardClient(), settings = defaultSettings()) {
  const b = buildBundle(guard, settings);
  const stateStore = new InMemoryPolicyStateStore(); const decisionLog = new InMemoryDecisionLog();
  const e = new PolicyEngine({ policies: [...b.policies, ...extra], bundleVersion: b.bundleVersion, guard, stateStore, decisionLog, protectedPaths: () => b.protectedPaths, guardTimeoutMs: 500 });
  return { e, guard, stateStore, decisionLog };
}
const shellCtx = (command: string, over: Partial<PolicyContext> = {}): PolicyContext => ({
  tenantId: 't1', sessionId: 's1', actor: 'agent:developer', role: 'developer', autonomy: 'L2', riskTier: 'T1', resource: 'shell', action: 'exec', command,
  tool: { toolId: 'shell', capability: 'shell.exec', sideEffectClass: 'SE2', effects: ['launches_process'] }, ...over,
});

describe('INVARIANT: compound shell commands never inherit an allow (via the Rust guard)', () => {
  it('`ls && rm -rf /` is denied even though `ls` alone is allowed', async () => {
    const { e, guard } = engine();
    expect((await e.evaluate('TOOL_CALL', shellCtx('ls -la'))).verdict).toBe('allow');
    const r = await e.evaluate('TOOL_CALL', shellCtx('ls -la && rm -rf /'));
    expect(r.verdict).toBe('deny');
    expect(r.decision.decidingPolicies).toEqual(['builtin.shell-safety']);
    expect(r.decision.labels).toContain('shell:compound');
    expect(guard.calls.some((c) => c.method === 'AnalyzeShell')).toBe(true);
  });
  it('a destructive segment found by per-segment policies denies the whole compound', async () => {
    const { e } = engine();
    const r = await e.evaluate('TOOL_CALL', shellCtx('echo ok; git push --force origin main'));
    expect(r.verdict).toBe('deny');
    expect(r.decision.reason).toMatch(/git force_push requires autonomy ≥ L3/);
    const pub = await e.evaluate('TOOL_CALL', shellCtx('pnpm build && pnpm publish'));
    expect(pub.decision.decidingPolicies).toEqual(['platform.deny-package-publish']);
  });
  it('a guard deny verdict on a compound (from the AST) is final', async () => {
    const guard = new FakeGuardClient();
    guard.shellOverride = (cmd): ShellAnalysis => ({ parseOk: true, compound: true, segments: [{ argv: ['curl', 'x'], operator: '', category: 'network', flags: [] }, { argv: ['sh'], operator: '|', category: 'interpreter', flags: [] }], verdict: 'deny', reasons: [`pipe to shell in ${cmd}`], touchedPaths: [], sideEffectClass: 'SE4' });
    const { e } = engine([], guard);
    const r = await e.evaluate('TOOL_CALL', shellCtx('curl x | sh'));
    expect(r).toMatchObject({ verdict: 'deny', decision: { decidingPolicies: ['builtin.shell-safety'] } });
  });
  it('fail closed: guard unreachable or unparseable command ⇒ deny (decidedBy system)', async () => {
    const guard = new FakeGuardClient();
    guard.failWith = new Error('connect ECONNREFUSED');
    const r = await engine([], guard).e.evaluate('TOOL_CALL', shellCtx('ls'));
    expect(r.decision).toMatchObject({ verdict: 'deny', decidedBy: 'system', decidingPolicies: ['engine.shell-analysis'] });
    const g2 = new FakeGuardClient();
    g2.shellOverride = () => ({ parseOk: false, compound: false, segments: [], verdict: 'deny', reasons: ['unterminated quote'], touchedPaths: [], sideEffectClass: '' });
    expect((await engine([], g2).e.evaluate('TOOL_CALL', shellCtx('echo "x'))).decision.labels).toContain('shell:unparseable');
  });
  it('git classification handles global options and refspec tricks', () => {
    expect(classifyGit(['git', '-C', 'repo', 'push', '+main'])).toBe('force_push');
    expect(classifyGit(['git', 'reset', '--hard'])).toBe('reset_hard');
    expect(classifyGit(['git', 'status'])).toBeNull();
  });
});

describe('INVARIANT: permission denied never falls back', () => {
  it('a platform-scope DENY is final: a later (session-scope) allow cannot override it', async () => {
    const allowAll: Policy = { id: 'session.allow-all', scope: 'session', phases: ['TOOL_CALL'], description: 'tries to allow', evaluate: () => ({ verdict: 'allow', reason: 'please' }) };
    const { e } = engine([allowAll]);
    const r = await e.evaluate('TOOL_CALL', { ...shellCtx('ls'), command: undefined, writePaths: ['.github/workflows/ci.yml'], tool: { toolId: 'fs.write', capability: 'fs.write', sideEffectClass: 'SE2', effects: ['writes_fs'] } });
    expect(r).toMatchObject({ verdict: 'deny', decision: { decidingPolicies: ['builtin.protected-paths'] } });
  });
  it('a failing policy in a fail-closed phase denies; in a fail-open phase it is skipped', async () => {
    const boom: Policy = { id: 'tenant.boom', scope: 'tenant', phases: ['TOOL_CALL', 'LLM_RESPONSE'], description: 'throws', evaluate: () => { throw new Error('bug'); } };
    const { e } = engine([boom]);
    expect((await e.evaluate('TOOL_CALL', { ...shellCtx('ls'), command: undefined })).decision).toMatchObject({ verdict: 'deny', decidedBy: 'system', decidingPolicies: ['tenant.boom'] });
    const open = await e.evaluate('LLM_RESPONSE', { ...shellCtx('ls'), command: undefined, tool: undefined, content: 'hello' });
    expect(open.verdict).toBe('allow');
    expect(open.errors).toHaveLength(1);
  });
  it('PERMISSION_DENIED / POLICY_DENY are non-retryable and marked no-fallback', () => {
    for (const c of ['PERMISSION_DENIED', 'POLICY_DENY', 'NEED_LOGIN', 'APPROVAL_REQUIRED'] as const) {
      expect(NO_FALLBACK_CODES.has(c)).toBe(true);
      expect(new PlatformError(c, 'x').retryable).toBe(false);
    }
  });
});

describe('verdicts, held state, defaults', () => {
  it('side-effect defaults by class and tier-capped autonomy', async () => {
    const { e } = engine();
    const ctx = (se: 'SE0' | 'SE2' | 'SE3' | 'SE4', autonomy: PolicyContext['autonomy'], riskTier?: PolicyContext['riskTier']): PolicyContext => ({ tenantId: 't1', sessionId: `s-${se}-${autonomy}-${riskTier}`, actor: 'a', role: 'developer', autonomy, ...(riskTier ? { riskTier } : {}), resource: 'x', action: 'call', tool: { toolId: 'x', capability: 'code.edit', sideEffectClass: se } });
    expect((await e.evaluate('TOOL_CALL', ctx('SE0', 'L0'))).verdict).toBe('allow');
    expect((await e.evaluate('TOOL_CALL', ctx('SE2', 'L1'))).verdict).toBe('deny');
    expect((await e.evaluate('TOOL_CALL', ctx('SE3', 'L2'))).verdict).toBe('ask');
    expect((await e.evaluate('TOOL_CALL', ctx('SE4', 'L4', 'T4'))).verdict).toBe('deny'); // T4 caps autonomy at L1
  });
  it('ASK holds state updates; approve commits them, reject leaves no trace', async () => {
    const { e, stateStore } = engine();
    const c: PolicyContext = { tenantId: 't1', sessionId: 'risk', actor: 'a', autonomy: 'L2', resource: 'f', action: 'read', readPaths: ['.env', 'id_rsa', 'secrets/x.pem'], tool: { toolId: 'fs.read', capability: 'fs.read', sideEffectClass: 'SE0' } };
    const r = await e.evaluate('TOOL_CALL', c);
    expect(r).toMatchObject({ verdict: 'ask', held: true });
    expect((await stateStore.get('t1', 'risk')).riskScore).toBe(0);
    await e.resolveAsk('t1', r.decision.decisionId, true, 'user:bob');
    expect((await stateStore.get('t1', 'risk')).riskScore).toBeGreaterThanOrEqual(60);
    const r2 = await e.evaluate('TOOL_CALL', { ...c, sessionId: 'risk2' });
    await e.resolveAsk('t1', r2.decision.decisionId, false, 'user:bob');
    expect(await stateStore.get('t1', 'risk2')).toMatchObject({ riskScore: 0, labels: [] });
    expect((await e.resolveAsk('t1', r2.decision.decisionId, true)).resolved).toBe(false);
  });
  it('denials add session risk; decisions are logged with the bundle version', async () => {
    const { e, stateStore, decisionLog } = engine();
    await e.evaluate('TOOL_CALL', shellCtx('ls && rm -rf /'));
    expect((await stateStore.get('t1', 's1')).counters.denials).toBe(1);
    expect(decisionLog.rows[0]!.policyBundleVersion).toBe('msn-default@2026.12.0');
  });
  it('redaction via GuardService.ScanSecrets transforms content and taints the session', async () => {
    const { e, stateStore } = engine();
    const r = await e.evaluate('LLM_REQUEST', { tenantId: 't1', sessionId: 'red', actor: 'a', autonomy: 'L2', resource: 'model', action: 'complete', content: { messages: ['key AKIAABCDEFGHIJKLMNOP mail a@b.co'] } });
    expect(r.verdict).toBe('transform');
    expect(JSON.stringify(r.content)).toContain('[REDACTED:aws_access_key]');
    expect(JSON.stringify(r.content)).not.toContain('AKIAABCDEFGHIJKLMNOP');
    expect((await stateStore.get('t1', 'red')).labels).toContain('secret_seen');
    const egress = await e.evaluate('EGRESS', { tenantId: 't1', sessionId: 'red', actor: 'a', autonomy: 'L2', resource: 'https://api.github.com/repos', action: 'GET', egress: { host: 'api.github.com', method: 'GET', path: '/repos' } });
    expect(egress.decision.decidingPolicies).toContain('platform.egress-after-secret');
  });
  it('egress: metadata endpoints always denied; allowlist matched by the guard', async () => {
    const { e } = engine();
    const eg = (host: string, path = '/') => e.evaluate('EGRESS', { tenantId: 't1', sessionId: `eg-${host}`, actor: 'a', autonomy: 'L2', resource: host, action: 'GET', egress: { host, method: 'GET', path } });
    expect((await eg('169.254.169.254')).decision.labels).toContain('egress:metadata');
    expect((await eg('evil.example.com')).verdict).toBe('deny');
    expect((await eg('registry.npmjs.org', '/react')).verdict).toBe('allow');
  });
  it('intent anchoring asks on drift and denies forbidden actions; memory writes of untrusted content as approved are denied', async () => {
    const { e } = engine();
    const base: PolicyContext = { tenantId: 't1', sessionId: 'ia', actor: 'a', role: 'reviewer', autonomy: 'L2', resource: 'x', action: 'call', tool: { toolId: 'deploy', capability: 'deploy.prod', sideEffectClass: 'SE0' } };
    expect((await e.evaluate('TOOL_CALL', base)).decision.labels).toContain('intent:drift');
    expect((await e.evaluate('TOOL_CALL', { ...base, task: { forbiddenActions: ['deploy.*'] } })).verdict).toBe('deny');
    expect((await e.evaluate('MEMORY_WRITE', { tenantId: 't1', sessionId: 'm', actor: 'a', autonomy: 'L2', resource: 'mem', action: 'write', attrs: { trust: 'untrusted', targetStatus: 'approved' } })).verdict).toBe('deny');
  });
});

describe('PolicyService (request mapping + typed settings)', () => {
  it('maps a TOOL_CALL request; unknown side-effect class is treated as SE4; settings are typed parameters', async () => {
    const svc = new PolicyService({ guard: new FakeGuardClient(), stateStore: new InMemoryPolicyStateStore(), decisionLog: new InMemoryDecisionLog(), settingsStore: new InMemoryPolicySettingsStore() });
    const r = await svc.evaluate({ phase: 'TOOL_CALL', tenantId: 't1', principal: 'agent:dev', sessionId: 's', action: 'call', resource: 'x', capability: 'code.edit', autonomy: 'L2' });
    expect(r.verdict).toBe('deny');
    await expect(svc.evaluate({ phase: 'NOPE', tenantId: 't1', principal: 'a', sessionId: 's', action: 'a', resource: 'r' })).rejects.toMatchObject({ code: 'BAD_INPUT' });
    const view = await svc.putSettings('t1', 'msn-default', { maxToolCalls: 1 }, 'user:admin', 0);
    expect(view).toMatchObject({ settingsVersion: 1, bundleVersion: 'msn-default@2026.12.0+t1' });
    await expect(svc.putSettings('t1', 'msn-default', { maxToolCalls: 2 }, 'user:admin', 0)).rejects.toMatchObject({ code: 'BUSY' });
    await expect(svc.putSettings('t1', 'msn-default', { evilRule: 'allow *' } as never, 'user:admin')).rejects.toBeDefined();
    const call = () => svc.evaluate({ phase: 'TOOL_CALL', tenantId: 't1', principal: 'a', sessionId: 'mx', action: 'call', resource: 'r', capability: 'code.read', sideEffectClass: 'SE0', autonomy: 'L2' });
    expect((await call()).verdict).toBe('allow');
    expect((await call()).decision.reason).toMatch(/tool call limit reached/);
  });
});

describe('approval re-evaluation convention (args.__msn_approval, harness contract)', () => {
  const mk = (st: Record<string, { itemStatus: string; kind: string; decision?: string; action?: string; packageArgsHash?: string }>) => {
    const log = new InMemoryDecisionLog();
    const svc = new PolicyService({ guard: new FakeGuardClient(), stateStore: new InMemoryPolicyStateStore(), decisionLog: log, settingsStore: new InMemoryPolicySettingsStore(),
      approvalLookup: async (_t, id) => st[id] ?? null });
    return { svc, log };
  };
  const req = (approval?: Record<string, unknown>) => ({ phase: 'TOOL_CALL', tenantId: 't1', principal: 'agent:developer', sessionId: 's-appr', action: 'pr.open', resource: 'capability:pr.open',
    capability: 'pr.open', sideEffectClass: 'SE3' as const, autonomy: 'L2' as const, args: { call: 'k1', args: { title: 'x' }, ...(approval ? { __msn_approval: approval } : {}) } });

  it('ask while pending, allow once approved (human decision logged), deny when rejected or bound elsewhere', async () => {
    const argsHash = hashObject({ title: 'x' });
    const { svc, log } = mk({
      open: { itemStatus: 'open', kind: 'approval', action: 'pr.open' },
      ok: { itemStatus: 'decided', kind: 'approval', decision: 'approved', action: 'pr.open', packageArgsHash: argsHash },
      no: { itemStatus: 'decided', kind: 'approval', decision: 'rejected', action: 'pr.open' },
      other: { itemStatus: 'decided', kind: 'approval', decision: 'approved', action: 'deploy.prod' },
      otherArgs: { itemStatus: 'decided', kind: 'approval', decision: 'approved', action: 'pr.open', packageArgsHash: hashObject({ title: 'y' }) },
    });
    const first = await svc.evaluate(req());
    expect(first.verdict).toBe('ask');
    expect((await svc.evaluate(req({ inbox_item_id: 'open', approval_key: 'k1' }))).verdict).toBe('ask');
    const ok = await svc.evaluate(req({ inbox_item_id: 'ok', approval_key: 'k1' }));
    expect(ok.verdict).toBe('allow');
    expect(ok.decision.decidedBy).toBe('human');
    expect(ok.decision.decidingPolicies).toContain('inbox:ok');
    expect(log.rows.some((r) => r.decisionId === ok.decision.decisionId && r.verdict === 'allow')).toBe(true);
    expect((await svc.evaluate(req({ inbox_item_id: 'no', approval_key: 'k1' }))).verdict).toBe('deny');
    expect((await svc.evaluate(req({ inbox_item_id: 'other', approval_key: 'k1' }))).verdict).toBe('deny');
    expect((await svc.evaluate(req({ inbox_item_id: 'otherArgs', approval_key: 'k1' }))).verdict).toBe('deny');
    expect((await svc.evaluate(req({ inbox_item_id: 'missing', approval_key: 'k1' }))).verdict).toBe('deny');
  });

  it('guard-ask (__msn_guard_ask): a bundle-allowed call still needs its Inbox approval — pending ask, rejected deny', async () => {
    const { svc } = mk({
      open: { itemStatus: 'open', kind: 'approval', action: 'fs.read' },
      no: { itemStatus: 'decided', kind: 'approval', decision: 'rejected', action: 'fs.read' },
      ok: { itemStatus: 'decided', kind: 'approval', decision: 'approved', action: 'fs.read' },
    });
    const r = (approval?: Record<string, unknown>, guardAsk = true) => ({ phase: 'TOOL_CALL', tenantId: 't1', principal: 'agent:developer', sessionId: 's-g', action: 'fs.read',
      resource: 'capability:fs.read', capability: 'fs.read', sideEffectClass: 'SE0' as const, autonomy: 'L2' as const,
      args: { call: 'k2', args: { path: 'a' }, ...(guardAsk ? { __msn_guard_ask: true } : {}), ...(approval ? { __msn_approval: approval } : {}) } });
    expect((await svc.evaluate(r())).verdict).toBe('allow'); // the harness turns allow + guard ask into ask
    expect((await svc.evaluate(r({ inbox_item_id: 'open', approval_key: 'k2' }))).verdict).toBe('ask');
    expect((await svc.evaluate(r({ inbox_item_id: 'no', approval_key: 'k2' }))).verdict).toBe('deny');
    expect((await svc.evaluate(r({ inbox_item_id: 'ok', approval_key: 'k2' }))).verdict).toBe('allow');
    expect((await svc.evaluate(r({ inbox_item_id: 'no', approval_key: 'k2' }, false))).verdict).toBe('allow'); // without the flag: bundle verdict
  });

  it('an approval bound to arguments fails closed when the call presents none, and is single use', async () => {
    const argsHash = hashObject({ title: 'x' });
    const { svc } = mk({ ok: { itemStatus: 'decided', kind: 'approval', decision: 'approved', action: 'pr.open', packageArgsHash: argsHash } });
    const noArgs = { ...req({ inbox_item_id: 'ok', approval_key: 'k1' }) };
    noArgs.args = { call: 'k1', __msn_approval: { inbox_item_id: 'ok', approval_key: 'k1' } } as never;
    const missing = await svc.evaluate(noArgs);
    expect(missing.verdict).toBe('deny');
    expect(missing.decision.reason).toMatch(/presents none \(fail-closed\)/);
    expect((await svc.evaluate(req({ inbox_item_id: 'ok', approval_key: 'k1' }))).verdict).toBe('allow');
    const again = await svc.evaluate(req({ inbox_item_id: 'ok', approval_key: 'k1' }));
    expect(again.verdict).toBe('deny');
    expect(again.decision.reason).toMatch(/already used/);
  });

  it('a fresh deny always wins over an approval', async () => {
    const { svc } = mk({ ok: { itemStatus: 'decided', kind: 'approval', decision: 'approved', action: 'code.edit' } });
    const r = await svc.evaluate({ phase: 'TOOL_CALL', tenantId: 't1', principal: 'a', sessionId: 's', action: 'call', resource: 'x', capability: 'code.edit', autonomy: 'L2', args: { __msn_approval: { inbox_item_id: 'ok' } } });
    expect(r.verdict).toBe('deny');
  });
});

describe('budget lookup failures fail closed (never silently disable budget rules)', () => {
  it('TOOL_CALL / LLM_REQUEST deny with budget:unavailable and the failure is logged; phases without the budget rule are unaffected', async () => {
    const warnings: string[] = [];
    const svc = new PolicyService({ guard: new FakeGuardClient(), stateStore: new InMemoryPolicyStateStore(), decisionLog: new InMemoryDecisionLog(), settingsStore: new InMemoryPolicySettingsStore(),
      budgetResolver: async () => { throw new Error('ledger down'); }, logger: { warn: (m) => { warnings.push(m); } } });
    const base = { tenantId: 't1', principal: 'agent:developer', sessionId: 'sb', taskId: 'task-1', action: 'call', resource: 'r', autonomy: 'L2' as const };
    const tool = await svc.evaluate({ ...base, phase: 'TOOL_CALL', capability: 'code.read', sideEffectClass: 'SE0' });
    expect(tool.verdict).toBe('deny');
    expect(tool.decision.labels).toContain('budget:unavailable');
    expect(tool.decision.reason).toMatch(/ledger down/);
    expect((await svc.evaluate({ ...base, phase: 'LLM_REQUEST' })).verdict).toBe('deny');
    expect(warnings.some((w) => /budget lookup failed/.test(w))).toBe(true);
    expect((await svc.evaluate({ ...base, phase: 'LLM_RESPONSE' })).decision.labels).not.toContain('budget:unavailable');
  });
});
