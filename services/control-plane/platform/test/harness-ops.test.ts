/**
 * Harness operations (console "Harness"): tier-default parity, computed policy matrix + approval points, budget control
 * (direct apply vs Inbox approval above the tier default), operator actions (intervention + event + pre-recorded actor),
 * the StreamEvents bridge, tRPC RBAC, and the gRPC client against an in-process HarnessAdminService/HarnessService.
 */
import * as grpc from '@grpc/grpc-js';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Caller } from '../src/api/facade.js';
import { ManualClock } from '../src/common/util.js';
import { testConfig } from '../src/config/config.js';
import { CollectingEventSink } from '../src/events/sink.js';
import { jsonToStruct } from '../src/grpc/codec.js';
import { InboxService } from '../src/inbox/inbox.service.js';
import { InterventionLogger } from '../src/inbox/interventions.js';
import { InMemoryInboxStore } from '../src/inbox/stores.js';
import { defaultSettings, PolicySettings } from '../src/policy/bundle.js';
import { BudgetManager, InMemoryBudgetStore } from '../src/work/budget.js';
import { HarnessBudgetService, InMemoryBudgetRequestStore, type ScopeInfo, type ScopeResolver } from '../src/harness-ops/budgets.js';
import { HarnessEventBridge } from '../src/harness-ops/event-bridge.js';
import { FakeHarnessOpsClient } from '../src/harness-ops/fake.client.js';
import { GrpcHarnessOpsClient, harnessError, loadHarnessProtos } from '../src/harness-ops/harness.client.js';
import { HarnessOpsService } from '../src/harness-ops/harness-ops.service.js';
import { approvalPoints, toolPolicyMatrix } from '../src/harness-ops/policy-matrix.js';
import { registerHarnessOps } from '../src/harness-ops/registry.js';
import { TIER_BUDGET, aboveTierDefault, tierBudget } from '../src/harness-ops/tier-defaults.js';
import { createCaller } from '../src/trpc/router.js';
import { PlatformError } from '../src/common/errors.js';

const here = dirname(fileURLToPath(import.meta.url));
const lead: Caller = { tenantId: 'ta', principal: { id: 'lena', kind: 'human', roles: ['lead'] }, roles: ['lead'] };

describe('tier budget defaults', () => {
  it('match the planner tier profiles (services/intelligence/ai decision/profiles.py)', () => {
    const py = readFileSync(resolve(here, '../../../intelligence/ai/src/msn_ai/decision/profiles.py'), 'utf8');
    for (const tier of ['T0', 'T1', 'T2', 'T3', 'T4'] as const) {
      const m = new RegExp(`RiskTier\\.${tier}: TierProfile\\([\\s\\S]*?TierBudget\\(([\\d_]+), ([\\d.]+), (\\d+), (\\d+)\\)`).exec(py);
      expect(m, tier).toBeTruthy();
      const [, tokens, usd, wall, calls] = m!;
      expect(TIER_BUDGET[tier]).toEqual({ tokens: Number(tokens!.replace(/_/g, '')), usd: Number(usd), wallClockSec: Number(wall), toolCalls: Number(calls) });
    }
  });
  it('caps read-only roles at 120 tool calls and flags dimensions above the default', () => {
    expect(tierBudget('T2', 'reviewer').toolCalls).toBe(120);
    expect(tierBudget('T2', 'developer').toolCalls).toBe(300);
    expect(aboveTierDefault({ tokens: 500_000, usd: 2 }, tierBudget('T1'))).toEqual(['tokens']);
    expect(aboveTierDefault({ tokens: 400_000 }, tierBudget('T1'))).toEqual([]);
  });
});

describe('tool policy matrix (computed from the bundle)', () => {
  it('derives allow/ask/deny/transform per tier from the real policies', async () => {
    const m = await toolPolicyMatrix(defaultSettings());
    const row = (k: string) => Object.fromEntries(m.rows.find((r) => r.key === k)!.cells.map((c) => [c.tier, c.verdict]));
    expect(m.tiers.find((t) => t.tier === 'T4')!.maxAutonomy).toBe('L1');
    expect(row('SE0')).toEqual({ T0: 'allow', T1: 'allow', T2: 'allow', T3: 'allow', T4: 'allow' });
    expect(row('SE2')).toEqual({ T0: 'allow', T1: 'allow', T2: 'allow', T3: 'allow', T4: 'deny' });
    expect(row('SE3')).toEqual({ T0: 'ask', T1: 'ask', T2: 'ask', T3: 'ask', T4: 'deny' });
    expect(row('SE4')).toEqual({ T0: 'ask', T1: 'deny', T2: 'deny', T3: 'deny', T4: 'deny' });
    expect(row('git:force_push')).toMatchObject({ T0: 'ask', T1: 'deny' });
    expect(row('rule:publish').T2).toBe('deny');
    expect(row('rule:infra').T2).toBe('ask');
    expect(row('content:redaction').T1).toBe('transform');
    expect(row('executes_foreign_code').T4).toBe('ask');
  });
  it('follows tenant settings (redaction off, git requirement override)', async () => {
    const s = PolicySettings.parse({ redaction: { pii: false, secrets: false }, gitRequirements: { push: { autonomy: 'L3' } } });
    const m = await toolPolicyMatrix(s, 7);
    expect(m.bundleVersion).toMatch(/\+t7$/);
    expect(m.rows.find((r) => r.key === 'content:redaction')!.cells[0]!.verdict).toBe('abstain');
    expect(m.rows.find((r) => r.key === 'git:push')!.cells.find((c) => c.tier === 'T1')!.verdict).toBe('deny');
  });
  it('approval points: plan/release human from T2, SE4 needs two approvers, budget raise needs a human', async () => {
    const ap = approvalPoints(await toolPolicyMatrix(defaultSettings()));
    const p = (k: string) => ap.points.find((x) => x.key === k)!;
    expect(p('plan').tiers).toMatchObject({ T1: 'rule', T2: 'human' });
    expect(p('se:SE4').tiers.T0).toBe('two_person');
    expect(p('se:SE3').tiers.T1).toBe('human');
    expect(p('budget').tiers.T0).toBe('human');
    expect(ap.sideEffects.find((s) => s.sideEffectClass === 'SE4')!.approvers).toBe(2);
  });
});

// ------------------------------------------------------------------ budgets
function budgetWorld() {
  const clock = new ManualClock();
  const inboxStore = new InMemoryInboxStore();
  const events = new CollectingEventSink();
  const interventions = new InterventionLogger(inboxStore, events, clock);
  const inbox = new InboxService(inboxStore, { clock, events, interventions });
  const budgets = new BudgetManager(new InMemoryBudgetStore(), events, clock);
  const scopes: Record<string, ScopeInfo> = {
    'ta|task|t1': { kind: 'task', id: 't1', taskId: 't1', workItemId: 'wi1', projectId: 'p1', riskTier: 'T1', role: 'developer', planned: { tokens: 400_000, usd: 8, wallClockSec: 3600, toolCalls: 200 } },
    'ta|agent_run|ar1': { kind: 'agent_run', id: 'ar1', taskId: 't1', workItemId: 'wi1', projectId: 'p1', riskTier: 'T1', role: 'developer' },
  };
  const resolver: ScopeResolver = { resolve: async (tenantId, s) => { const x = scopes[`${tenantId}|${s.kind}|${s.id}`]; if (!x) throw new PlatformError('NOT_FOUND', 'no such task'); return x; } };
  const svc = new HarnessBudgetService({ budgets, requests: new InMemoryBudgetRequestStore(), resolver, inbox, interventions, events, clock });
  return { clock, inbox, interventions, events, budgets, svc };
}

describe('budget control', () => {
  it('applies a change within the tier default directly (intervention + events) and creates the budget chain', async () => {
    const w = budgetWorld();
    const r = await w.svc.set({ tenantId: 'ta', ref: 'user:lena' }, { scope: { kind: 'task', id: 't1' }, limits: { tokens: 300_000, usd: 6 }, reason: 'tighten for a small fix' });
    expect(r.status).toBe('applied');
    expect(r.view.budget!.limits).toMatchObject({ tokens: 300_000, usd: 6 });
    expect(r.view.tierDefault).toEqual(TIER_BUDGET.T1);
    expect(await w.budgets.get('ta', { kind: 'work_item', id: 'wi1' })).toBeTruthy();
    expect(w.events.ofType('budget.limits_changed')).toHaveLength(1);
    expect(w.events.ofType('harness.budget_changed')).toHaveLength(1);
    const iv = await w.interventions.list('ta');
    expect(iv).toMatchObject([{ type: 'policy_override', actor: 'user:lena', taskId: 't1' }]);
  });

  it('above the tier default: pending Inbox approval; requester cannot approve; approver applies; rejection closes', async () => {
    const w = budgetWorld();
    const r = await w.svc.set({ tenantId: 'ta', ref: 'user:lena' }, { scope: { kind: 'task', id: 't1' }, limits: { tokens: 900_000 }, reason: 'large refactor needs more context' });
    expect(r.status).toBe('pending_approval');
    if (r.status !== 'pending_approval') return;
    expect(r.aboveDefault).toEqual(['tokens']);
    expect(r.view.budget!.limits.tokens).toBeUndefined(); // nothing applied yet
    await expect(w.svc.set({ tenantId: 'ta', ref: 'user:lena' }, { scope: { kind: 'task', id: 't1' }, limits: { usd: 1 }, reason: 'another change' })).rejects.toMatchObject({ code: 'BUSY' });
    const ap = await w.inbox.getApproval('ta', r.request.approvalId);
    expect(ap).toMatchObject({ action: 'harness.budget.raise', sideEffectClass: 'SE2', requestedBy: 'user:lena' });
    await expect(w.inbox.decideApproval('ta', ap!.approvalId, { approver: { id: 'lena', kind: 'human', roles: ['approver'] }, decision: 'approved', rationale: 'mine', packageHash: ap!.packageHash })).rejects.toBeTruthy();
    expect((await w.svc.reconcile('ta')).applied).toEqual([]);
    await w.inbox.decideApproval('ta', ap!.approvalId, { approver: { id: 'abe', kind: 'human', roles: ['approver'] }, decision: 'approved', rationale: 'justified', packageHash: ap!.packageHash });
    expect((await w.svc.reconcile('ta')).applied).toEqual([r.request.requestId]);
    expect((await w.svc.reconcile('ta')).applied).toEqual([]); // idempotent
    const v = await w.svc.view('ta', { kind: 'task', id: 't1' });
    expect(v.budget!.limits.tokens).toBe(900_000);
    expect(v.pending).toBeNull();
    expect(v.history[0]).toMatchObject({ status: 'applied' });

    const r2 = await w.svc.set({ tenantId: 'ta', ref: 'user:lena' }, { scope: { kind: 'agent_run', id: 'ar1' }, limits: { usd: 50 }, reason: 'expensive model' });
    if (r2.status !== 'pending_approval') throw new Error('expected approval');
    const ap2 = (await w.inbox.getApproval('ta', r2.request.approvalId))!;
    await w.inbox.decideApproval('ta', ap2.approvalId, { approver: { id: 'abe', kind: 'human', roles: ['approver'] }, decision: 'rejected', rationale: 'no', packageHash: ap2.packageHash });
    expect((await w.svc.reconcile('ta')).rejected).toEqual([r2.request.requestId]);
    expect((await w.svc.view('ta', { kind: 'agent_run', id: 'ar1' })).budget!.limits.usd).toBeUndefined();
    expect(w.events.ofType('harness.budget_change_rejected')).toHaveLength(1);
  });

  it('is tenant-scoped: another tenant cannot view or change the scope', async () => {
    const w = budgetWorld();
    await expect(w.svc.view('tb', { kind: 'task', id: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(w.svc.set({ tenantId: 'tb', ref: 'user:x' }, { scope: { kind: 'task', id: 't1' }, limits: { usd: 1 }, reason: 'nope nope' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

// ------------------------------------------------------------------ operator actions + bridge
function opsWorld() {
  const clock = new ManualClock();
  const inboxStore = new InMemoryInboxStore();
  const events = new CollectingEventSink();
  const interventions = new InterventionLogger(inboxStore, events, clock);
  const client = new FakeHarnessOpsClient();
  const bridge = new HarnessEventBridge(client, { reconnectMs: 0 });
  const w = budgetWorld();
  let lease: { holder: string; fencingToken: number; expiresAt: string } | null = null;
  const svc = new HarnessOpsService({
    client, bridge, budgets: w.svc, interventions, events, clock,
    policy: { bundleView: async () => ({ settings: defaultSettings(), settingsVersion: 0 }) as never },
    workflows: { lease: async () => (lease ? { ...lease, taskId: 't', tenantId: 'ta', heartbeatAt: '' } : null) },
  });
  return { clock, events, interventions, client, bridge, svc, setLease: (l: typeof lease) => { lease = l; } };
}

describe('operator actions', () => {
  it('steer/cancel: intervention + event first, then the harness with the pre-recorded actor', async () => {
    const w = opsWorld();
    w.client.add('ta', 'hs_1');
    const r = await w.svc.steer(lead, 'hs_1', { message: 'use the existing helper', reasonCode: 'AGENT_WRONG_APPROACH' });
    const steer = w.client.calls.find((c) => c.method === 'steer')!;
    expect(steer.args[1]).toBe(`user:lena#${r.interventionId}`);
    expect(await w.interventions.list('ta')).toMatchObject([{ interventionId: r.interventionId, type: 'steering', taskId: 't_hs_1', workItemId: 'wi_hs_1' }]);
    expect(w.events.ofType('harness.operator_action')[0]).toMatchObject({ actor: 'user:lena', payload: { action: 'steer', sessionId: 'hs_1' } });
    await w.svc.cancel(lead, 'hs_1', { reason: 'scope changed', reasonCode: 'SPEC_GAP' });
    expect((await w.interventions.list('ta')).map((i) => i.type).sort()).toEqual(['cancel', 'steering']);
    await expect(w.svc.steer(lead, 'hs_1', { message: 'x', reasonCode: 'OTHER' })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('another tenant gets NOT_FOUND and nothing is logged', async () => {
    const w = opsWorld();
    w.client.add('tb', 'hs_b');
    await expect(w.svc.session(lead, 'hs_b')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(w.svc.pause(lead, 'hs_b', { reason: 'look', reasonCode: 'OTHER' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(w.svc.events(lead, 'hs_b', 0)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await w.interventions.list('ta')).toHaveLength(0);
    expect(w.events.events).toHaveLength(0);
  });

  it('a failed harness call is followed by operator_action_failed', async () => {
    const w = opsWorld();
    w.client.add('ta', 'hs_1');
    const getSession = w.client.getSession.bind(w.client);
    w.client.getSession = async (ref) => { const d = await getSession(ref); w.client.failWith = new PlatformError('UPSTREAM_TRANSIENT', 'runner down'); return d; };
    await expect(w.svc.pause(lead, 'hs_1', { reason: 'inspect', reasonCode: 'OTHER' })).rejects.toMatchObject({ code: 'UPSTREAM_TRANSIENT' });
    expect(w.events.ofType('harness.operator_action_failed')[0]).toMatchObject({ payload: { action: 'pause', code: 'UPSTREAM_TRANSIENT' } });
  });

  it('resume needs a newer live lease; otherwise the operator records a resume request', async () => {
    const w = opsWorld();
    w.client.add('ta', 'hs_p', { state: 'paused' });
    const d = await w.svc.session(lead, 'hs_p');
    expect(d.operator).toMatchObject({ canResume: false, canRequestResume: true, latestCheckpointId: 'cp_2' });
    await expect(w.svc.resume(lead, 'hs_p', { reason: 'go on', reasonCode: 'OTHER' })).rejects.toMatchObject({ code: 'STALE_FENCING_TOKEN' });
    await expect(w.svc.resumeFromCheckpoint(lead, 'hs_p', { checkpointId: 'cp_1', reason: 'old one', reasonCode: 'OTHER' })).rejects.toMatchObject({ code: 'CONFLICT' });
    const rr = await w.svc.resumeFromCheckpoint(lead, 'hs_p', { checkpointId: 'cp_2', reason: 'approved offline', reasonCode: 'POLICY_REQUIRED' });
    expect(rr).toMatchObject({ status: 'pending', checkpointId: 'cp_2' });
    expect(rr.requestedBy).toBe(`user:lena#${rr.interventionId}`);
    w.setLease({ holder: 'orchestrator', fencingToken: 9, expiresAt: new Date(w.clock.now().getTime() + 60_000).toISOString() });
    const ok = await w.svc.resume(lead, 'hs_p', { reason: 'lease holder ready', reasonCode: 'OTHER' });
    expect(ok).toMatchObject({ state: 'queued', fencingToken: 9 });
    expect(w.client.calls.find((c) => c.method === 'resume')!.args).toEqual(['cp_2', 9]);
    expect((await w.interventions.list('ta')).every((i) => i.type === 'takeover')).toBe(true);
  });
});

describe('StreamEvents bridge', () => {
  it('opens on demand, deduplicates replays across reconnects and pages by cursor', async () => {
    const w = opsWorld();
    w.client.add('ta', 'hs_1');
    w.client.emit('hs_1', { seq: 1, type: 'turn.started', data: { turn: 0 }, at: 'a1' });
    const first = await w.svc.events(lead, 'hs_1', 0);
    expect(first.items.map((e) => e.type)).toEqual(['turn.started']);
    w.client.emit('hs_1', { seq: 2, type: 'tool.completed', data: {}, at: 'a2' });
    const second = await w.svc.events(lead, 'hs_1', first.cursor);
    expect(second.items.map((e) => [e.cursor, e.type])).toEqual([[2, 'tool.completed']]);
    w.client.endRun('hs_1');
    const third = await w.svc.events(lead, 'hs_1', second.cursor); // reconnect replays history: deduplicated
    expect(third.items).toEqual([]);
    expect(w.client.calls.filter((c) => c.method === 'streamEvents').length).toBe(2);
    w.client.emit('hs_1', { seq: 1, type: 'turn.started', data: { turn: 1 }, at: 'b1' }); // new runner epoch (seq restarts)
    expect((await w.svc.events(lead, 'hs_1', third.cursor)).items).toHaveLength(1);
  });
  it('closes idle streams', () => {
    let now = 0;
    const client = new FakeHarnessOpsClient();
    client.add('ta', 'hs_1');
    const b = new HarnessEventBridge(client, { idleMs: 1000, now: () => now });
    b.poll('ta', 'hs_1', 0);
    expect(client.subscribers('hs_1')).toBe(1);
    now = 5000;
    expect(b.gc()).toBe(1);
    expect(client.subscribers('hs_1')).toBe(0);
  });
});

// ------------------------------------------------------------------ tRPC RBAC
describe('tRPC harness.* RBAC', () => {
  const ctxFor = (roles: string[], kind: 'user' | 'service' = 'user', tenantId = 'ta') => ({ auth: { tenantId, principal: { id: 'u', kind: 'human' as const, roles }, roles, kind, subject: 'u' } });
  it('viewers read; only lead/admin act; service credentials are refused', async () => {
    const w = opsWorld();
    w.client.add('ta', 'hs_1');
    const facade = {};
    registerHarnessOps(facade, w.svc);
    const as = (roles: string[], kind: 'user' | 'service' = 'user') => createCaller({ facade: facade as never, ...ctxFor(roles, kind) });
    expect((await as(['viewer']).harness.sessions.list({})).items).toHaveLength(1);
    expect((await as(['viewer']).harness.policyMatrix()).rows.length).toBeGreaterThan(10);
    await expect(as(['viewer']).harness.actions.steer({ sessionId: 'hs_1', message: 'x' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(as(['member']).harness.actions.pause({ sessionId: 'hs_1', reason: 'look at it' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(as(['approver']).harness.budgets.set({ scope: { kind: 'task', id: 't1' }, limits: { usd: 1 }, reason: 'cheaper' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(as(['admin'], 'service').harness.sessions.list({})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await as(['lead']).harness.actions.steer({ sessionId: 'hs_1', message: 'focus on AC-1' })).toMatchObject({ ok: true });
    expect(await as(['admin']).harness.actions.pause({ sessionId: 'hs_1', reason: 'inspect state' })).toMatchObject({ checkpointId: 'cp_2' });
    await expect(as(['lead']).harness.actions.steer({ sessionId: 'hs_1', message: '' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

// ------------------------------------------------------------------ gRPC client against an in-process harness
describe('GrpcHarnessOpsClient', () => {
  it('speaks HarnessAdminService + HarnessService, maps errors and streams events', async () => {
    const protoDir = testConfig({}).MSN_PROTO_DIR;
    const protos = loadHarnessProtos(protoDir);
    const svcDef = (p: string) => (protos.msn as grpc.GrpcObject & { harness: { v1: Record<string, grpc.ServiceClientConstructor> } }).harness.v1[p]!.service;
    const server = new grpc.Server();
    const seen: Record<string, unknown> = {};
    server.addService(svcDef('HarnessAdminService'), {
      ListSessions: (c: grpc.ServerUnaryCall<Record<string, unknown>, unknown>, cb: grpc.sendUnaryData<unknown>) => {
        seen.list = c.request;
        cb(null, { sessions: [{ sessionId: 'hs_1', taskId: 't1', state: 'running', loopPhase: 'act', fencingToken: 3, spent: { tokens: 10 } }], nextPageToken: 'tok' });
      },
      GetSession: (c: grpc.ServerUnaryCall<{ tenantId: string }, unknown>, cb: grpc.sendUnaryData<unknown>) => {
        if (c.request.tenantId !== 'ta') { cb({ code: grpc.status.NOT_FOUND, details: 'NOT_FOUND: session hs_1 not found' } as grpc.ServiceError, null); return; }
        cb(null, { summary: { sessionId: 'hs_1', state: 'paused' }, loopPhase: 'observe', steps: [{ turn: 1, toolCalls: [{ callId: 'w1', capability: 'fs.write', status: 'ok', verdict: 'allow', args: jsonToStruct({ path: 'a.ts' }) }] }],
          budget: { dimensions: [{ name: 'tokens', used: 5, limit: 10, pct: 50, status: 'ok' }] }, journal: { entries: 4, chainValid: true }, sandbox: { profileId: 'dev-build', credentialProxy: 'configured', attestation: { digest: 'd', verified: true } } });
      },
      ListCheckpoints: (_c: unknown, cb: grpc.sendUnaryData<unknown>) => cb(null, { checkpoints: [{ checkpointId: 'cp', latest: true, resumable: true, sequence: 2 }] }),
      ResumeFromCheckpoint: (_c: unknown, cb: grpc.sendUnaryData<unknown>) => cb({ code: grpc.status.PERMISSION_DENIED, details: 'SANDBOX_NOT_ATTESTED: resume refused' } as grpc.ServiceError, null),
      GetRunnerHealth: (_c: unknown, cb: grpc.sendUnaryData<unknown>) => cb(null, { runnerId: 'r1', maxSessions: 4, tenantSessionsByState: { running: 2 }, drivers: [{ name: 'docker', healthy: true }] }),
    });
    server.addService(svcDef('HarnessService'), {
      Steer: (c: grpc.ServerUnaryCall<Record<string, unknown>, unknown>, cb: grpc.sendUnaryData<unknown>) => { seen.steer = c.request; cb(null, { ok: true }); },
      Pause: (_c: unknown, cb: grpc.sendUnaryData<unknown>) => cb(null, { checkpointId: 'cp', workspaceFingerprint: 'fp' }),
      Resume: (_c: unknown, cb: grpc.sendUnaryData<unknown>) => cb({ code: grpc.status.ABORTED, details: 'STALE_FENCING_TOKEN: resume requires a fencing token greater than 3' } as grpc.ServiceError, null),
      Cancel: (_c: unknown, cb: grpc.sendUnaryData<unknown>) => cb(null, { ok: true }),
      StreamEvents: (call: grpc.ServerWritableStream<unknown, unknown>) => { call.write({ seq: 1, sessionId: 'hs_1', type: 'turn.started', data: jsonToStruct({ turn: 0 }), at: 'x' }); call.end(); },
    });
    const port = await new Promise<number>((res, rej) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => (e ? rej(e) : res(p))));
    const c = new GrpcHarnessOpsClient(protoDir, `127.0.0.1:${port}`, 3000);
    try {
      const page = await c.listSessions('ta', { states: ['running'], agentRole: 'qa', limit: 10 });
      expect(seen.list).toMatchObject({ tenantId: 'ta', states: ['running'], agentRole: 'qa', pageSize: 10 });
      expect(page).toMatchObject({ nextCursor: 'tok', items: [{ sessionId: 'hs_1', loopPhase: 'act', spent: { tokens: 10 } }] });
      const d = await c.getSession({ tenantId: 'ta', sessionId: 'hs_1' });
      expect(d.steps[0]!.toolCalls[0]).toMatchObject({ callId: 'w1', verdict: 'allow', args: { path: 'a.ts' } });
      expect(d.sandbox).toMatchObject({ credentialProxy: 'configured', attestation: { verified: true } });
      expect(d.budget[0]).toMatchObject({ name: 'tokens', pct: 50 });
      await expect(c.getSession({ tenantId: 'tb', sessionId: 'hs_1' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(c.resumeFromCheckpoint({ tenantId: 'ta', sessionId: 'hs_1' }, { checkpointId: 'cp', actor: 'user:x', reason: 'r' })).rejects.toMatchObject({ code: 'SANDBOX_NOT_ATTESTED' });
      await expect(c.resume({ tenantId: 'ta', sessionId: 'hs_1' }, 'cp', 3)).rejects.toMatchObject({ code: 'STALE_FENCING_TOKEN' });
      await c.steer({ tenantId: 'ta', sessionId: 'hs_1' }, 'hi', 'user:x#iv_1');
      expect(seen.steer).toMatchObject({ session: { tenantId: 'ta', sessionId: 'hs_1' }, message: 'hi', actor: 'user:x#iv_1' });
      expect((await c.runnerHealth('ta')).tenantSessionsByState).toEqual({ running: 2 });
      const evs: string[] = [];
      await new Promise<void>((res, rej) => c.streamEvents({ tenantId: 'ta', sessionId: 'hs_1' }, (e) => evs.push(`${e.seq}:${e.type}:${String(e.data.turn)}`), (err) => (err ? rej(err) : res())));
      expect(evs).toEqual(['1:turn.started:0']);
    } finally {
      c.close();
      server.forceShutdown();
    }
  });
  it('maps an unreachable runner to UPSTREAM_TRANSIENT', () => {
    expect(harnessError({ code: 14, details: 'connect ECONNREFUSED' })).toMatchObject({ code: 'UPSTREAM_TRANSIENT' });
    expect(harnessError({ code: 5, details: 'NOT_FOUND: x' })).toMatchObject({ code: 'NOT_FOUND' });
  });
});
