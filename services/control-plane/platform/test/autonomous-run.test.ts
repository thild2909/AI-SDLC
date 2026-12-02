/**
 * Fully automated ("Autonomous" mode) SDLC run: defects that blocked, looped or needlessly escalated a run with real
 * agents — gates vs harness check evidence, policy asks, autopilot budgets / signals, harness escalations.
 */
import { describe, expect, it } from 'vitest';
import type { EvidenceInputLike } from '../src/common/contracts.js';
import type { Principal } from '../src/common/tx.js';
import { ManualClock } from '../src/common/util.js';
import { FakeGuardClient } from '../src/clients/guard.client.js';
import { CollectingEventSink } from '../src/events/sink.js';
import { computeEvidenceId, computeLineageKey, normalizeEvidenceInput, type BindingRecord, type StoredEvidence } from '../src/evidence/core.js';
import { evaluateGate, taskGates } from '../src/evidence/gates.js';
import { jsonToStruct } from '../src/grpc/codec.js';
import { PlatformGrpcServer } from '../src/grpc/server.js';
import { AutopilotDecider, reasonFingerprint } from '../src/inbox/autopilot.js';
import { mintAutopilotPrincipal } from '../src/inbox/autopilot-principal.js';
import { InboxService } from '../src/inbox/inbox.service.js';
import { InMemoryInboxStore } from '../src/inbox/stores.js';
import type { EscalationPayload } from '../src/inbox/types.js';
import { LifecycleService } from '../src/lifecycle/lifecycle.service.js';
import { buildBundle, defaultSettings } from '../src/policy/bundle.js';
import { InMemoryDecisionLog } from '../src/policy/decision-log.js';
import { PolicyEngine } from '../src/policy/engine.js';
import { InMemoryPolicySettingsStore, PolicyService } from '../src/policy/policy.service.js';
import { InMemoryPolicyStateStore } from '../src/policy/state.js';
import type { PolicyContext } from '../src/policy/types.js';
import { ReviewReadiness } from '../src/reviews/readiness.js';
import { InMemoryWorkStore } from '../src/work/memory-store.js';
import { WorkItemService } from '../src/work/work-items.service.js';
import { uniqueTenant } from './helpers.js';

// ------------------------------------------------------------------ gates
const NOW = new Date('2026-12-01T12:00:00Z');
let n = 0;
function ev(method: string, result: StoredEvidence['result'], over: Partial<EvidenceInputLike> = {}): StoredEvidence {
  const input = normalizeEvidenceInput({
    tenantId: 't1', projectId: 'p1', subject: { kind: 'task', id: 'task1' }, operation: `${method}#${n++}`, method, result, confidence: 'observed', authority: 'our_run',
    producer: { principal: 'system:harness' }, ...over,
  });
  return { ...input, evidenceId: computeEvidenceId(input), lineageKey: computeLineageKey(input), evidenceVersion: 1, createdAt: NOW.toISOString() };
}
const bind = (e: StoredEvidence): BindingRecord => ({ tenantId: 't1', evidenceId: e.evidenceId, targetKind: 'task', targetId: 'task1', role: 'proof', boundAt: '2026-12-01T11:00:00Z' });
const g2 = (tier: 'T1' | 'T2' | 'T3', evidence: StoredEvidence[]) => evaluateGate({ gateResultId: 'gr', tenantId: 't1', taskId: 'task1', tier, gate: 'G2', acceptanceCriteria: [], evidence, bindings: evidence.map(bind), now: NOW }).result;

describe('gates accept the evidence real producers emit', () => {
  it('G2 at T3: sast (code review) satisfies static_analysis, secrets_scan satisfies secret_scan', () => {
    const base = [ev('lint', 'passed'), ev('typecheck', 'passed')];
    expect(g2('T3', base).reasons.join(' ')).toMatch(/missing evidence: secret_scan.*missing evidence: static_analysis \(any of static_analysis\/static\/sast\)/s);
    expect(g2('T3', [...base, ev('secrets_scan', 'passed'), ev('sast', 'passed')]).status).toBe('passed');
    expect(g2('T3', [...base, ev('secret_scan', 'passed'), ev('sast', 'failed')]).status).toBe('failed');
  });
  it('lint / typecheck reported not_applicable by the harness pass with a note; anything else (or another producer) does not', () => {
    const na = ev('typecheck', 'skipped', { params: { not_applicable: true, reason: 'no type checker configured' } });
    const r = g2('T1', [ev('lint', 'passed'), na]);
    expect(r.status).toBe('passed');
    expect(r.reasons.join(' ')).toMatch(/typecheck not applicable: no type checker configured/);
    expect(g2('T1', [ev('lint', 'passed'), ev('typecheck', 'skipped')]).status).toBe('blocked');
    expect(g2('T1', [ev('lint', 'passed'), ev('typecheck', 'skipped', { params: { not_applicable: true }, producer: { principal: 'agent:developer' } })]).status).toBe('blocked');
    expect(g2('T2', [ev('lint', 'passed'), ev('typecheck', 'passed'), ev('secret_scan', 'skipped', { params: { not_applicable: true } })]).status).toBe('blocked');
  });
  it('read-only roles skip G2/G3/G4/GD (no checks, no code change to review)', () => {
    expect(taskGates('T2', 'architect')).toEqual(['G1']);
    expect(taskGates('T3', 'planner')).toEqual(['G1']);
    expect(taskGates('T2', 'developer')).toEqual(['G1', 'G2', 'G3', 'G4', 'GD']);
  });
});

// ------------------------------------------------------------------ policy
function engine() {
  const guard = new FakeGuardClient();
  const b = buildBundle(guard, defaultSettings());
  return new PolicyEngine({ policies: b.policies, bundleVersion: b.bundleVersion, guard, stateStore: new InMemoryPolicyStateStore(), decisionLog: new InMemoryDecisionLog(), protectedPaths: () => b.protectedPaths, guardTimeoutMs: 500 });
}
const toolCtx = (role: string, capability: string, over: Partial<PolicyContext> = {}): PolicyContext => ({
  tenantId: 't1', sessionId: `s-${role}-${capability}`, actor: `agent:${role}`, role: role as never, autonomy: 'L2', riskTier: 'T2', resource: capability, action: capability,
  tool: { toolId: capability, capability, sideEffectClass: 'SE0' }, ...over,
});

describe('policy: no needless asks in a sandboxed autonomous run', () => {
  it('role capabilities speak the harness taxonomy (agents/roles/*.json) incl. native Claude Code aliases', async () => {
    const e = engine();
    for (const [role, cap] of [['architect', 'fs.read'], ['planner', 'fs.glob'], ['ba', 'fs.search'], ['developer', 'git.read'], ['developer', 'lint.run'], ['developer', 'check.run'],
      ['developer', 'pkg.install'], ['developer', 'plan.update'], ['reviewer', 'fs.read'], ['verifier', 'check.run'], ['qa', 'shell.read']] as const) {
      const r = await e.evaluate('TOOL_CALL', toolCtx(role, cap));
      expect(r.decision.labels, `${role} ${cap}`).not.toContain('intent:drift');
    }
    expect((await e.evaluate('TOOL_CALL', toolCtx('architect', 'deploy.run'))).decision.labels).toContain('intent:drift');
  });
  it('CI tools follow agents/roles/*.json: devops/release dispatch + status, qa/verifier status only (least privilege)', async () => {
    const { readFileSync } = await import('node:fs');
    const { HARNESS_ROLE_CAPABILITIES } = await import('../src/policy/builtins.js');
    const role = (r: string) => JSON.parse(readFileSync(new URL(`../../../../agents/roles/${r}.json`, import.meta.url), 'utf8')) as { allowed_capabilities: string[] };
    const grants: Record<string, string[]> = { devops: ['ci.dispatch', 'ci.run_status'], release: ['ci.dispatch', 'ci.run_status'], qa: ['ci.run_status'], verifier: ['ci.run_status'] };
    for (const [r, caps] of Object.entries(grants)) {
      const ci = role(r).allowed_capabilities.filter((c) => c.startsWith('ci.')).sort();
      expect(ci, r).toEqual([...caps].sort());
      expect(HARNESS_ROLE_CAPABILITIES[r]!.filter((c) => c.startsWith('ci.')).sort(), `mirror ${r}`).toEqual([...caps].sort());
    }
    for (const r of ['developer', 'architect', 'reviewer', 'monitoring']) expect(role(r).allowed_capabilities.some((c) => c.startsWith('ci.')), r).toBe(false);
    // the harness mirror does not widen qa/verifier to dispatch
    expect(HARNESS_ROLE_CAPABILITIES.qa).not.toContain('ci.dispatch');
    expect(HARNESS_ROLE_CAPABILITIES.verifier).not.toContain('ci.dispatch');
  });
  it('a capability the sealed task contract allows is not re-checked against the role list; outside the contract still asks', async () => {
    const e = engine();
    const inContract = await e.evaluate('TOOL_CALL', toolCtx('reviewer', 'custom.tool', { task: { allowedCapabilities: ['custom.*'] } }));
    expect(inContract.decision.labels).not.toContain('intent:drift');
    const outside = await e.evaluate('TOOL_CALL', toolCtx('developer', 'fs.read', { task: { allowedCapabilities: ['git.read'] } }));
    expect(outside.decision.reason).toMatch(/outside the task's approved intent/);
    // fs.read implies Glob / Grep / LS in the contract as well
    expect((await e.evaluate('TOOL_CALL', toolCtx('developer', 'fs.glob', { task: { allowedCapabilities: ['fs.read'] } }))).decision.labels).not.toContain('intent:drift');
  });
  it('budget threshold: no ask at AGENT_START / TOOL_CALL (deny only on exhaustion); LLM_REQUEST still asks', async () => {
    const e = engine();
    const budget = { spentUsd: 9, limitUsd: 10 };
    expect((await e.evaluate('AGENT_START', { tenantId: 't1', sessionId: 'b1', actor: 'a', autonomy: 'L2', resource: 'task:x', action: 'agent.start', budget })).verdict).toBe('allow');
    expect((await e.evaluate('TOOL_CALL', toolCtx('developer', 'fs.read', { budget }))).verdict).toBe('allow');
    expect((await e.evaluate('LLM_REQUEST', { tenantId: 't1', sessionId: 'b2', actor: 'a', autonomy: 'L2', resource: 'llm', action: 'complete', budget })).verdict).toBe('ask');
    expect((await e.evaluate('TOOL_CALL', toolCtx('developer', 'fs.read', { budget: { spentUsd: 10, limitUsd: 10 } }))).verdict).toBe('deny');
  });
  it('REQUEST budget.extend asks (no more unconditional ×1.5 extensions); other REQUEST actions are unaffected', async () => {
    const e = engine();
    const r = await e.evaluate('REQUEST', { tenantId: 't1', sessionId: 'x', actor: 'a', autonomy: 'L2', resource: 'task:t', action: 'budget.extend' });
    expect(r).toMatchObject({ verdict: 'ask', decision: { decidingPolicies: ['builtin.budget-extension'] } });
    expect((await e.evaluate('REQUEST', { tenantId: 't1', sessionId: 'x', actor: 'a', autonomy: 'L2', resource: 'r', action: 'other' })).verdict).toBe('allow');
  });
  it('session risk: shell words are not paths, a sensitive path counts once, and only calls adding risk are asked', async () => {
    const guard = new FakeGuardClient();
    guard.shellOverride = (cmd) => ({ parseOk: true, compound: false, segments: [{ argv: cmd.split(' '), operator: '', category: '', flags: [] }], verdict: 'allow', reasons: [], touchedPaths: [], sideEffectClass: 'SE1' });
    const b = buildBundle(guard, defaultSettings());
    const e = new PolicyEngine({ policies: b.policies, bundleVersion: b.bundleVersion, guard, stateStore: new InMemoryPolicyStateStore(), decisionLog: new InMemoryDecisionLog(), protectedPaths: () => b.protectedPaths });
    const sh = (command: string): PolicyContext => ({ ...toolCtx('developer', 'shell.exec'), sessionId: 'sr', command, tool: { toolId: 'shell', capability: 'shell.exec', sideEffectClass: 'SE1' } });
    expect((await e.evaluate('TOOL_CALL', sh('grep -r secret src'))).decision.riskScore).toBe(0);
    const read = (p: string): PolicyContext => ({ ...toolCtx('developer', 'fs.read'), sessionId: 'sr', args: { path: p } });
    for (let i = 0; i < 5; i++) await e.evaluate('TOOL_CALL', read('.env.example'));
    expect((await e.evaluate('TOOL_CALL', read('.env.example'))).decision.riskScore).toBe(20);
    await e.evaluate('TOOL_CALL', read('a.pem'));
    const third = await e.evaluate('TOOL_CALL', read('b.key')); // 60 ≥ threshold: this call adds risk ⇒ ask
    expect(third.verdict).toBe('ask');
    const write = { ...toolCtx('developer', 'fs.write'), sessionId: 'sr', tool: { toolId: 'w', capability: 'fs.write', sideEffectClass: 'SE1' as const }, args: { path: 'src/x.ts' } };
    expect((await e.evaluate('TOOL_CALL', write)).verdict).toBe('allow'); // no new risk ⇒ no ask for later workspace writes
  });
  it('re-evaluating a pending approval holds no session state again (no hold per poll)', async () => {
    const stateStore = new InMemoryPolicyStateStore();
    const svc = new PolicyService({ guard: new FakeGuardClient(), stateStore, decisionLog: new InMemoryDecisionLog(), settingsStore: new InMemoryPolicySettingsStore(),
      approvalLookup: async () => ({ itemStatus: 'open', kind: 'approval', action: 'pr.open' }) });
    const req = { phase: 'TOOL_CALL', tenantId: 't1', principal: 'a', sessionId: 'hold', action: 'pr.open', resource: 'x', capability: 'pr.open', sideEffectClass: 'SE3' as const, autonomy: 'L2' as const };
    const first = await svc.evaluate({ ...req, args: { call: 'k' } });
    expect(first).toMatchObject({ verdict: 'ask', held: true });
    const poll = await svc.evaluate({ ...req, args: { call: 'k', __msn_approval: { inbox_item_id: 'q1', approval_key: 'k' } } });
    expect(poll).toMatchObject({ verdict: 'ask', held: false });
  });
});

// ------------------------------------------------------------------ autopilot + lifecycle
const pkg = (action: string, sideEffectClass = 'SE2', extra: Record<string, unknown> = {}) => ({ action, sideEffectClass, impact: { summary: 'impact', affectedComponents: [] }, evidenceIds: [], ...extra });
const esc = (reason: string, extra: Record<string, unknown> = {}) => ({ reason, source: 'repair_limit', options: [{ id: 'retry', label: 'Retry' }, { id: 'cancel', label: 'Cancel' }], recommendedOptionId: 'retry', ...extra });

async function world(opts: { maxRetries?: number; maxBudgetExtensions?: number; failSignals?: number } = {}) {
  const clock = new ManualClock();
  const events = new CollectingEventSink();
  const inbox = new InboxService(new InMemoryInboxStore(), { clock, events });
  const workItems = new WorkItemService(new InMemoryWorkStore(), events, clock);
  const tenantId = uniqueTenant();
  const wi = await workItems.create(tenantId, { projectId: 'p1', kind: 'feature', title: 'Autopilot me', createdBy: 'user:ann', autopilot: true }, { kind: 'human', id: 'ann' });
  const signals: Array<{ name: string; payload: Record<string, unknown> }> = [];
  let failures = opts.failSignals ?? 0;
  const lifecycle = new LifecycleService({
    inbox, workItems, events,
    orchestrations: { get: async () => ({ workItemId: wi.workItemId, workflowId: 'wf', runId: 'r1', status: 'submitted' }) },
    orchestrator: { signal: async (_ref: unknown, name: string, payload: Record<string, unknown>) => { if (failures > 0) { failures--; throw new Error('orchestrator down'); } signals.push({ name, payload }); } },
    policy: { resolveAsk: async () => undefined },
  } as never);
  const decider = new AutopilotDecider({ inbox, workItems, lifecycle, events, clock, graceSec: 0, sandboxGraceSec: 0, maxRetries: opts.maxRetries ?? 2, maxBudgetExtensions: opts.maxBudgetExtensions ?? 2, logger: { warn: () => undefined } });
  const common = { requestedBy: 'orchestrator', workItemId: wi.workItemId, projectId: 'p1' };
  return { clock, events, inbox, workItems, tenantId, wi, signals, lifecycle, decider, common };
}

describe('autopilot: escalation budget per task + root cause; harness escalations are free', () => {
  it('harness escalations are answered retry AND signalled (the orchestrator waits on them), never cancelled and never spend the retry budget', async () => {
    const w = await world({ maxRetries: 1 });
    for (let i = 0; i < 3; i++) {
      const h = await w.inbox.escalate(w.tenantId, { ...w.common, taskId: 't_dev', requestedBy: 'system:harness', escalation: esc(`turn limit reached (${i + 40} turns)`, { origin: 'harness' }) });
      expect((await w.decider.sweep(w.tenantId))[0]).toMatchObject({ itemId: h.itemId, outcome: 'decided', decision: 'retry' });
    }
    // the orchestrator awaits the harness's own Inbox item (no second question): each decision must reach it
    expect(w.signals.map((x) => [x.name, x.payload.decision])).toEqual([['approval_decided', 'retry'], ['approval_decided', 'retry'], ['approval_decided', 'retry']]);
    const real = await w.inbox.escalate(w.tenantId, { ...w.common, taskId: 't_dev', escalation: esc('gates still failing after 3 repair attempt(s): G2') });
    expect((await w.decider.sweep(w.tenantId))[0]).toMatchObject({ itemId: real.itemId, outcome: 'decided', decision: 'retry' });
    expect(w.signals.at(-1)).toMatchObject({ name: 'approval_decided', payload: { decision: 'retry', inbox_item_id: real.itemId } });
  });
  it('counts per task and reason fingerprint: another task or another cause has its own budget', async () => {
    const w = await world({ maxRetries: 1 });
    const decide = async (taskId: string, reason: string) => {
      await w.inbox.escalate(w.tenantId, { ...w.common, taskId, escalation: esc(reason) });
      return (await w.decider.sweep(w.tenantId))[0];
    };
    expect(await decide('t_a', 'gates still failing after 3 repair attempt(s): G2 lint')).toMatchObject({ outcome: 'decided', decision: 'retry' });
    expect(await decide('t_b', 'gates still failing after 3 repair attempt(s): G2 lint')).toMatchObject({ outcome: 'decided', decision: 'retry' });
    expect(await decide('t_a', 'graph failed 2 time(s): timeout')).toMatchObject({ outcome: 'decided', decision: 'retry' });
    expect(await decide('t_a', 'gates still failing after 6 repair attempt(s): G2 lint')).toMatchObject({ outcome: 'gave_up', decision: 'cancel' });
    expect(reasonFingerprint('after 3 attempts on t_01m8sj918rmapc0ps5wezn0eej')).toBe(reasonFingerprint('after 7 attempts on t_01m8sk000000000000000000000'));
  });
  it('task-scoped questions (graph interrupts) are answered with the task default and bounded per task + question', async () => {
    const w = await world({ maxRetries: 2 });
    const ask = async () => {
      const q = await w.inbox.askQuestion(w.tenantId, { ...w.common, taskId: 't_dev', question: { question: 'budget exhausted on usd (100%)', options: [{ id: 'free_text', label: 'Answer in free text' }], recommendedOptionId: 'free_text', allowFreeText: true } });
      return { q, r: (await w.decider.sweep(w.tenantId))[0] };
    };
    const { q } = await ask();
    expect((await w.inbox.getItem(w.tenantId, q.itemId)).response!.text).toMatch(/^\[autopilot assumption\] No additional input from the requester: continue with the most reasonable approach/);
    await ask();
    const third = await ask();
    expect(third.r).toMatchObject({ outcome: 'gave_up' });
    expect((await w.inbox.getItem(w.tenantId, third.q.itemId)).status).toBe('open');
  });
});

describe('autopilot: approvals', () => {
  it('segregation of duties: a T3 spec of the submitter is left to a human; the inbox refuses autopilot on the submitter\'s behalf', async () => {
    const w = await world();
    const mine = await w.inbox.requestApproval(w.tenantId, { ...w.common, requestedBy: 'user:ann', package: pkg(`spec:${w.wi.workItemId}`, 'SE0', { risk: { tier: 'T3' } }) });
    const r = await w.decider.sweep(w.tenantId);
    expect(r[0]).toMatchObject({ itemId: mine.item.itemId, outcome: 'skipped' });
    expect(r[0]!.reason).toMatch(/stage gate/);
    await expect(w.inbox.decideApproval(w.tenantId, mine.approval.approvalId, { approver: mintAutopilotPrincipal('user:ann'), decision: 'approved', rationale: 'x', packageHash: mine.approval.packageHash }))
      .rejects.toMatchObject({ reason: 'NOT_HUMAN' });
    // the submitter themself at T3: segregation of duties still applies
    await expect(w.inbox.decideApproval(w.tenantId, mine.approval.approvalId, { approver: { id: 'ann', kind: 'human', roles: ['approver'] }, decision: 'approved', rationale: 'x', packageHash: mine.approval.packageHash }))
      .rejects.toMatchObject({ reason: 'SELF_APPROVAL' });
  });
  it('budget.extend is approved at most N times per task, and harness tool approvals send no orchestrator signal', async () => {
    const w = await world({ maxBudgetExtensions: 1 });
    const ext = () => w.inbox.requestApproval(w.tenantId, { ...w.common, taskId: 't_dev', requestedBy: 'system:harness', package: pkg('budget.extend', 'SE0', { details: { dimension: 'usd' } }) });
    const first = await ext();
    expect((await w.decider.sweep(w.tenantId))[0]).toMatchObject({ itemId: first.item.itemId, outcome: 'decided' });
    const second = await ext();
    expect((await w.decider.sweep(w.tenantId))[0]).toMatchObject({ itemId: second.item.itemId, outcome: 'gave_up' });
    const tool = await w.inbox.requestApproval(w.tenantId, { ...w.common, taskId: 't_dev', requestedBy: 'system:harness', package: pkg('shell.exec', 'SE1', { details: { call_id: 'c1', args: { command: 'node -e 1' } } }) });
    expect((await w.decider.sweep(w.tenantId, { sandboxOnly: true })).filter((x) => x.outcome === 'decided').map((x) => x.itemId)).toEqual([tool.item.itemId]);
    expect(w.events.ofType('autopilot.gave_up')).toHaveLength(1); // the capped extension is reported once, not per tick
    expect(w.signals).toEqual([]);
  });
  it('the fast sandbox sweep only decides SE0–SE1 approvals', async () => {
    const w = await world();
    const q = await w.inbox.askQuestion(w.tenantId, { ...w.common, question: { question: 'DB?', options: [{ id: 'pg', label: 'pg' }], recommendedOptionId: 'pg' } });
    const rel = await w.inbox.requestApproval(w.tenantId, { ...w.common, package: pkg(`release:${w.wi.workItemId}`, 'SE3') });
    const sb = await w.inbox.requestApproval(w.tenantId, { ...w.common, taskId: 't1', requestedBy: 'system:harness', package: pkg('fs.write', 'SE1', { details: { native: true, args: { path: 'a' } } }) });
    expect((await w.decider.sweep(w.tenantId, { sandboxOnly: true })).map((x) => x.itemId)).toEqual([sb.item.itemId]);
    expect((await w.inbox.getItem(w.tenantId, q.itemId)).status).toBe('open');
    expect((await w.inbox.getItem(w.tenantId, rel.item.itemId)).status).toBe('open');
  });
  it('an item failing on every tick is reported once as autopilot.failed', async () => {
    const w = await world();
    await w.inbox.askQuestion(w.tenantId, { ...w.common, question: { question: 'DB?', options: [{ id: 'pg', label: 'pg' }], recommendedOptionId: 'pg' } });
    const broken = new AutopilotDecider({ inbox: w.inbox, workItems: w.workItems, lifecycle: { decide: async () => { throw new Error('NOT_AUTHORIZED'); } }, events: w.events, clock: w.clock, graceSec: 0, maxRetries: 2, logger: { warn: () => undefined } });
    for (let i = 0; i < 4; i++) expect((await broken.sweep(w.tenantId))[0]).toMatchObject({ outcome: 'failed' });
    expect(w.events.ofType('autopilot.failed')).toHaveLength(1);
  });
});

describe('lifecycle signals: lost deliveries, timeout escalations', () => {
  it('a failed signal is queued and re-delivered by retryFailedSignals', async () => {
    const w = await world({ failSignals: 1 });
    await w.inbox.askQuestion(w.tenantId, { ...w.common, question: { question: 'DB?', options: [{ id: 'pg', label: 'pg' }], recommendedOptionId: 'pg' } });
    await w.decider.sweep(w.tenantId);
    expect(w.signals).toEqual([]);
    expect(w.lifecycle.pendingSignalCount).toBe(1);
    expect(await w.lifecycle.retryFailedSignals()).toBe(1);
    expect(w.signals[0]).toMatchObject({ name: 'answer' });
    expect(w.lifecycle.pendingSignalCount).toBe(0);
  });
  it('a timeout escalation of an already decided approval re-delivers the decision and closes the escalation', async () => {
    const w = await world();
    const spec = await w.inbox.requestApproval(w.tenantId, { ...w.common, package: pkg(`spec:${w.wi.workItemId}`, 'SE0', { risk: { tier: 'T1' } }) });
    const bob: Principal = { id: 'bob', kind: 'human', roles: ['approver'] };
    await w.inbox.decideApproval(w.tenantId, spec.approval.approvalId, { approver: bob, decision: 'approved', rationale: 'ok', packageHash: spec.approval.packageHash }); // signal "lost"
    const e = await w.inbox.escalate(w.tenantId, { ...w.common, escalation: esc(`spec approval timed out after 24h (inbox ${spec.item.itemId})`, { diagnosis: { inbox_item_id: spec.item.itemId, signal: 'spec_approved' } }) });
    expect((await w.decider.sweep(w.tenantId))[0]).toMatchObject({ itemId: e.itemId, outcome: 'decided', decision: 'resignal' });
    expect(w.signals).toEqual([expect.objectContaining({ name: 'spec_approved', payload: expect.objectContaining({ inbox_item_id: spec.item.itemId, approved: true }) })]);
    expect((await w.inbox.getItem(w.tenantId, e.itemId)).status).toBe('cancelled');
  });
  it('a timeout escalation of a still-open item is left alone; a human decision on it uses the waited signal', async () => {
    const w = await world();
    const two = await w.inbox.requestApproval(w.tenantId, { ...w.common, package: pkg(`plan:${w.wi.workItemId}`, 'SE4') });
    const e = await w.inbox.escalate(w.tenantId, { ...w.common, escalation: esc('plan approval timed out', { diagnosis: { inbox_item_id: two.item.itemId, signal: 'plan_approved' } }) });
    const r = await w.decider.sweep(w.tenantId);
    expect(r.find((x) => x.itemId === e.itemId)).toBeUndefined();
    await w.lifecycle.decide(w.tenantId, e.itemId, { id: 'bob', kind: 'human', roles: ['approver'] }, { decision: 'resolve', optionId: 'cancel' });
    expect(w.signals.at(-1)).toMatchObject({ name: 'plan_approved', payload: { decision: 'cancel', inbox_item_id: e.itemId, escalated_inbox_item_id: two.item.itemId } });
  });
});

// ------------------------------------------------------------------ gRPC: harness evidence, escalations, review rendezvous
function grpcWorld() {
  const clock = new ManualClock();
  const inbox = new InboxService(new InMemoryInboxStore(), { clock });
  const recorded: Array<{ input: EvidenceInputLike }> = []; const bound: Array<{ id: string; target: { kind: string; id: string } }> = [];
  const subject = { taskId: 't_dev', workItemId: 'wi_1', projectId: 'p1', tier: 'T2', specId: 'ext:wi_1', acceptanceCriteria: [{ acId: 'AC-1' }, { acId: 'AC-2' }], blockingOpenQuestions: 0, externalSpec: true };
  const evidence = {
    subjectForTask: async () => subject,
    record: async (_t: string, input: EvidenceInputLike) => { recorded.push({ input }); return { evidenceId: `ev_${recorded.length}`, evidenceVersion: 1 }; },
    bind: async (_t: string, id: string, target: { kind: string; id: string }) => { bound.push({ id, target }); },
    storeArtifact: async () => ({ sha256: 'a'.repeat(64) }),
  };
  const workflows = { getTask: async (_t: string, id: string) => (id === 't_dev' ? { taskId: 't_dev', workItemId: 'wi_1' } : Promise.reject(new Error('nf'))) };
  const server = new PlatformGrpcServer({ evidence, inbox, workflows, workItems: { get: async () => Promise.reject(new Error('nf')) } } as never, '.');
  const h = server.handlers() as unknown as Record<string, Record<string, (call: unknown, cb: (e: unknown, r: unknown) => void) => void>>;
  const call = (svc: string, m: string, request: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolve, reject) =>
    h[svc]![m]!({ request, metadata: { get: () => [] } }, (e, r) => (e ? reject(e) : resolve(r as Record<string, unknown>))));
  return { inbox, server, recorded, bound, call };
}
const harnessCheck = (check_id: string, result: string, extra: Record<string, unknown> = {}) => ({
  scope: { tenantId: 't1', projectId: 'p1' },
  evidence: jsonToStruct({ kind: 'check_result', produced_by: 'harness', task_id: 't_dev', contract_hash: 'c', session_id: 's', at: 'now', data: { check_id, result, capability: 'check.run', ...extra } }),
});

describe('gRPC platform side', () => {
  it('check_result: <check>:<AC> binds that AC; task-level integration binds every AC; not_applicable is recorded as skipped + flag', async () => {
    const g = grpcWorld();
    await g.call('evidence', 'Record', harnessCheck('unit:AC-2', 'passed'));
    expect(g.bound.map((b) => b.target)).toEqual([{ kind: 'task', id: 't_dev' }, { kind: 'acceptance_criterion', id: 'ext:wi_1:AC-2' }]);
    g.bound.length = 0;
    await g.call('evidence', 'Record', harnessCheck('integration', 'passed'));
    expect(g.bound.map((b) => b.target.id)).toEqual(['t_dev', 'ext:wi_1:AC-1', 'ext:wi_1:AC-2']);
    g.bound.length = 0;
    await g.call('evidence', 'Record', harnessCheck('lint', 'passed'));
    expect(g.bound.map((b) => b.target.id)).toEqual(['t_dev']);
    await g.call('evidence', 'Record', harnessCheck('typecheck', 'not_applicable', { reason: 'no tsconfig / mypy' }));
    expect(g.recorded.at(-1)!.input).toMatchObject({ method: 'typecheck', result: 'skipped', params: { not_applicable: true, reason: 'no tsconfig / mypy' } });
  });
  it('Escalate keeps the orchestrator options + recommendation and marks harness escalations; Ask supersedes them', async () => {
    const g = grpcWorld();
    const orch = await g.call('inbox', 'Escalate', { scope: { tenantId: 't1' }, taskId: 't_dev', reason: 'gates failing', diagnosis: jsonToStruct({ options: ['retry', 'cancel', 'replan'], recommended: 'retry' }) });
    const o = await g.inbox.getItem('t1', String(orch.inboxItemId));
    expect(o.payload).toMatchObject({ options: [{ id: 'retry' }, { id: 'cancel' }, { id: 'replan', label: 'Re-plan' }], recommendedOptionId: 'retry', origin: 'orchestrator' });
    const harn = await g.call('inbox', 'Escalate', { scope: { tenantId: 't1' }, taskId: 't_dev', reason: 'turn limit', diagnosis: jsonToStruct({ kind: 'turns', agent_run_id: 'ar1', session_id: 's1' }) });
    expect(((await g.inbox.getItem('t1', String(harn.inboxItemId))).payload as EscalationPayload)).toMatchObject({ origin: 'harness', options: [{ id: 'retry' }, { id: 'cancel' }] });
    await g.call('inbox', 'Ask', { scope: { tenantId: 't1' }, taskId: 't_dev', question: 'turn limit — how to proceed?' });
    expect((await g.inbox.getItem('t1', String(harn.inboxItemId))).status).toBe('cancelled');
    expect((await g.inbox.getItem('t1', String(orch.inboxItemId))).status).toBe('open');
  });
});

describe('gRPC: work item result diff (harness PublishResult)', () => {
  it('workspace_diff with work_item_id and no task_id is recorded with a work-item subject + head/base/branch params', async () => {
    const g = grpcWorld();
    await g.call('evidence', 'Record', { scope: { tenantId: 't1', projectId: 'p1' }, evidence: jsonToStruct({ kind: 'workspace_diff', produced_by: 'harness', work_item_id: 'wi_1', at: 'now',
      data: { unified_diff: 'diff --git a/x b/x', head_commit: 'h1', base_commit: 'b1', changed_files: ['x'], branch: 'msn/wi_1' } }) });
    expect(g.recorded.at(-1)!.input).toMatchObject({ subject: { kind: 'work_item', id: 'wi_1' }, method: 'workspace_diff', environment: { commit: 'h1' },
      params: { scope: 'work_item', head_commit: 'h1', base_commit: 'b1', branch: 'msn/wi_1', changed_files: ['x'] } });
    expect(g.bound.at(-1)!.target).toEqual({ kind: 'work_item', id: 'wi_1' });
  });
});

describe('review readiness rendezvous', () => {
  it('awaitTask waits for the in-flight analysis, bounded by the timeout', async () => {
    const r = new ReviewReadiness();
    expect(await r.awaitTask('t', 'x', 10)).toBe(true);
    let done!: () => void;
    r.track('t', 'x', new Promise<void>((res) => { done = res; }));
    expect(r.pending('t', 'x')).toBe(true);
    expect(await r.awaitTask('t', 'x', 20)).toBe(false);
    setTimeout(done, 5);
    expect(await r.awaitTask('t', 'x', 1000)).toBe(true);
    expect(r.pending('t', 'x')).toBe(false);
  });
});
