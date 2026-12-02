/**
 * gRPC round trip (@grpc/grpc-js clients → server on an ephemeral port) following the Go orchestrator's contract:
 * work-item G1 on spec_replay evidence, transitions, UpsertPlan {plan_id, task_ids}, ClaimTask renew/deny semantics,
 * completion only with a matching passing gate summary, inbox (wi: questions, SE4 two-person), idempotent Append.
 */
import type * as grpc from '@grpc/grpc-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { jsonToStruct, structToJson } from '../src/grpc/codec.js';
import { decodeStatusDetails } from '../src/grpc/status.js';
import { dbAvailable, startHarness, type Harness } from './app-harness.js';

const up = await dbAvailable();
const OK = 'ERROR_CODE_UNSPECIFIED';

describe.skipIf(!up)('gRPC platform services', () => {
  let h: Harness;
  let work: grpc.Client; let evidence: grpc.Client; let inbox: grpc.Client; let events: grpc.Client; let policy: grpc.Client;
  let wi = ''; let prj = '';
  const scope = () => ({ tenantId: h.tenantA, projectId: prj, principal: 'orchestrator', role: 'AGENT_ROLE_ORCHESTRATOR' });
  const errOf = (e: unknown) => decodeStatusDetails((e as grpc.ServiceError).metadata.get('grpc-status-details-bin')[0] as Buffer);

  beforeAll(async () => {
    h = await startHarness();
    work = h.grpcClient('WorkService'); evidence = h.grpcClient('EvidenceService'); inbox = h.grpcClient('InboxService'); events = h.grpcClient('EventService'); policy = h.grpcClient('PolicyService');
    prj = `p-${h.tenantA.slice(-8)}`;
    await h.inject('POST', '/v1/projects', { token: 'tokA', body: { name: 'P', projectId: prj } });
    wi = (await h.inject('POST', '/v1/work-items', { token: 'tokA', body: { projectId: prj, kind: 'feature', title: 'Checkout' } })).json.workItemId;
  });
  afterAll(async () => { await h?.close(); });

  it('EventService.Append is hash-chained and idempotent on idempotency_key', async () => {
    const env = { eventType: 'work_item.orchestration_started', eventVersion: 1, tenantId: h.tenantA, workItemId: wi, actor: 'orchestrator', idempotencyKey: `wf:${wi}:1`, payload: jsonToStruct({ v: 1 }), occurredAt: { seconds: 1_790_000_000, nanos: 0 } };
    const a = await h.call(events, 'Append', env);
    const b = await h.call(events, 'Append', { ...env, payload: jsonToStruct({ v: 2 }) });
    expect(a.eventId).toBe(b.eventId);
    expect(a.entryHash).toMatch(/^[0-9a-f]{64}$/);
    expect(structToJson(b.payload)).toEqual({ v: 1 });
  });

  it('work-item G1 from spec_replay evidence; transitions to specified (agents refused in-band)', async () => {
    const rec = await h.call(evidence, 'Record', { scope: scope(), evidence: jsonToStruct({ kind: 'spec_replay', work_item_id: wi, spec_id: 'spec_ext', spec_version: 1, tier: 'T1', ambiguity_score: 0.1, replay_score: 0.92, blocking_open_questions: 0, acceptance: ['AC-1'] }) });
    expect(rec.evidenceId).toMatch(/^ev_/);
    const g1 = await h.call(evidence, 'EvaluateGates', { scope: scope(), workItemId: wi, gates: ['G1'] });
    expect(g1).toMatchObject({ allPassed: true, gates: [{ gate: 'G1', status: 'passed' }] });
    expect(g1.summaryHash).toMatch(/^[0-9a-f]{64}$/);
    const t = (to: string, actorKind = 'orchestrator', reason = '') => h.call(work, 'TransitionWorkItem', { ref: { tenantId: h.tenantA, workItemId: wi }, to, actorKind, reason });
    expect((await t('discovery', 'agent')).code).toBe('ERROR_CODE_PERMISSION_DENIED');
    for (const [to, reason] of [['discovery', 'triaged'], ['clarifying', 'discovery_complete'], ['specified', 'g1_passed']]) expect((await t(to!, 'orchestrator', reason)).code, to).toBe(OK);
  });

  let tasks: Record<string, string> = {};
  it('UpsertPlan (orchestrator format) returns plan_id + task_ids and is idempotent; T1 plans auto-approve on `planned`', async () => {
    const desc = jsonToStruct({ work_item_id: wi, tier: 'T1', spec_id: 'spec_ext', spec_version: 1, plan_hash: 'ph1', tasks: [
      { id: 'T1', role: 'developer', title: 'implement', side_effect_class: 'SE2', acceptance_refs: ['AC-1'], ownership_paths: ['src/**'] },
      { id: 'T2', role: 'qa', title: 'test', depends_on: ['T1'], side_effect_class: 'SE1', acceptance_refs: ['AC-1'] },
    ] });
    const a = structToJson(await h.call(work, 'UpsertPlan', { scope: scope(), workItemId: wi, descriptor: desc }));
    const b = structToJson(await h.call(work, 'UpsertPlan', { scope: scope(), workItemId: wi, descriptor: desc }));
    expect(a).toMatchObject({ plan_id: `wf_${wi}`, changed: true });
    expect(b).toMatchObject({ changed: false, task_ids: a.task_ids });
    tasks = a.task_ids as Record<string, string>;
    expect((await h.call(work, 'TransitionWorkItem', { ref: { tenantId: h.tenantA, workItemId: wi }, to: 'planned', actorKind: 'orchestrator', reason: 'plan_approved' })).code).toBe(OK);
    expect((await h.call(work, 'TransitionWorkItem', { ref: { tenantId: h.tenantA, workItemId: wi }, to: 'in_progress', actorKind: 'orchestrator', reason: 'execution_started' })).code).toBe(OK);
  });

  let token = 0;
  it('ClaimTask: new token; other holder on a live lease → granted=false; same holder renews with the same token; deps enforced', async () => {
    const c1 = await h.call(work, 'ClaimTask', { tenantId: h.tenantA, taskId: tasks.T1, holder: 'wf-A', ttlSec: 90 });
    expect(c1.granted).toBe(true);
    token = Number(c1.fencingToken);
    expect(token).toBeGreaterThan(0);
    expect(await h.call(work, 'ClaimTask', { tenantId: h.tenantA, taskId: tasks.T1, holder: 'wf-B', ttlSec: 90 })).toMatchObject({ granted: false });
    const renew = await h.call(work, 'ClaimTask', { tenantId: h.tenantA, taskId: tasks.T1, holder: 'wf-A', ttlSec: 90 });
    expect(Number(renew.fencingToken)).toBe(token);
    expect(await h.call(work, 'ValidateFencing', { tenantId: h.tenantA, taskId: tasks.T1, fencingToken: token })).toEqual({ valid: true });
    expect(await h.call(work, 'ValidateFencing', { tenantId: h.tenantA, taskId: tasks.T1, fencingToken: token - 1 })).toEqual({ valid: false });
    const e = await h.call(work, 'ClaimTask', { tenantId: h.tenantA, taskId: tasks.T2, holder: 'wf-A', ttlSec: 90 }).catch((x) => x);
    expect(errOf(e).error).toMatchObject({ code: 13, retryable: false });
  });

  it('AddDelegatedTask: ready child of the leased parent, plan hash unchanged, idempotent, other tenant refused (RLS)', async () => {
    const req = { scope: scope(), workItemId: wi, parentTaskId: tasks.T1, delegationId: `dlg-${wi}`, role: 'qa', title: 'delegated: tests', ownershipPaths: ['src/auth/**'],
      sideEffectClass: 'SIDE_EFFECT_CLASS_SE1', depth: 1, budget: { tokens: 200, usd: 0.1, wallClockSec: 60, toolCalls: 5 }, idempotencyKey: `wf:${wi}:dlg-1`, requestedBy: 'agent:developer' };
    const before = structToJson(await h.call(work, 'GetWorkItem', { tenantId: h.tenantA, workItemId: wi }));
    const a = await h.call(work, 'AddDelegatedTask', req);
    expect(a).toMatchObject({ created: true });
    expect(a.taskId).toMatch(/^t_dlg_/);
    expect(await h.call(work, 'AddDelegatedTask', req)).toEqual({ taskId: a.taskId, created: false });
    const after = structToJson(await h.call(work, 'GetWorkItem', { tenantId: h.tenantA, workItemId: wi })) as { plan: { profileHash: string }; tasks: Array<{ taskId: string; status: string }> };
    expect(after.plan.profileHash).toBe((before as { plan: { profileHash: string } }).plan.profileHash);
    expect(after.tasks.find((t) => t.taskId === a.taskId)).toMatchObject({ status: 'ready' });
    const foreign = await h.call(work, 'AddDelegatedTask', { ...req, scope: { ...scope(), tenantId: h.tenantB }, idempotencyKey: 'x' }).catch((x) => x);
    expect((foreign as grpc.ServiceError).code).toBe(5);
    // the child is leasable (the orchestrator claims it under its own fencing token), then released by cancel
    const c = await h.call(work, 'ClaimTask', { tenantId: h.tenantA, taskId: a.taskId, holder: 'wf-A', ttlSec: 30 });
    expect(c.granted).toBe(true);
    expect((await h.call(work, 'TransitionTask', { tenantId: h.tenantA, taskId: a.taskId, to: 'cancelled', actorKind: 'orchestrator', reason: 'cancelled', fencingToken: c.fencingToken })).code).toBe(OK);
  });

  it('INVARIANT over gRPC: completed only for actor=orchestrator with a gate_summary_hash of passing gates', async () => {
    const tt = (req: Record<string, unknown>) => h.call(work, 'TransitionTask', { tenantId: h.tenantA, taskId: tasks.T1, to: 'completed', fencingToken: token, ...req });
    expect((await tt({ actorKind: 'harness', gateSummaryHash: 'x' })).code).toBe('ERROR_CODE_PERMISSION_DENIED');
    expect((await tt({ actorKind: 'agent' })).code).toBe('ERROR_CODE_PERMISSION_DENIED');
    expect((await tt({ actorKind: 'orchestrator' })).code).toBe('ERROR_CODE_BAD_INPUT');
    // evidence: lint skipped (≠ passed) → gates not passed
    const rec = (method: string, result: string, target: { kind: string; id: string }) => h.call(evidence, 'Record', { scope: scope(), evidence: jsonToStruct({
      subject: { kind: 'task', id: tasks.T1 }, operation: `${method}-run`, method, result, confidence: 'observed', authority: 'our_run', producer: { principal: 'harness' },
      environment: { commit: 'abcdef1' }, bindings: [{ target_kind: target.kind, target_id: target.id, role: 'proof' }] }) });
    await rec('lint', 'skipped', { kind: 'task', id: tasks.T1! });
    await rec('typecheck', 'passed', { kind: 'task', id: tasks.T1! });
    await rec('unit_test', 'passed', { kind: 'acceptance_criterion', id: 'spec_ext:AC-1' });
    const bad = await h.call(evidence, 'EvaluateGates', { scope: scope(), taskId: tasks.T1, gates: ['G1', 'G2', 'G3'] });
    expect(bad.allPassed).toBe(false);
    expect(bad.gates.find((g: { gate: string }) => g.gate === 'G2').status).toBe('blocked');
    expect((await tt({ actorKind: 'orchestrator', gateSummaryHash: bad.summaryHash })).code).toBe('ERROR_CODE_BAD_INPUT');
    // a real lint pass (new version in the lineage) → gates pass → completion accepted with the matching hash
    await h.call(evidence, 'Record', { scope: scope(), evidence: jsonToStruct({ subject: { kind: 'task', id: tasks.T1 }, operation: 'lint-run', method: 'lint', result: 'passed', confidence: 'observed', authority: 'our_run', producer: { principal: 'harness' }, environment: { commit: 'abcdef2' }, bindings: [{ target_kind: 'task', target_id: tasks.T1, role: 'proof' }] }) });
    const good = await h.call(evidence, 'EvaluateGates', { scope: scope(), taskId: tasks.T1, gates: ['G1', 'G2', 'G3'] });
    expect(good.allPassed).toBe(true);
    expect((await tt({ actorKind: 'orchestrator', gateSummaryHash: 'f'.repeat(64) })).code).toBe('ERROR_CODE_BUSY');
    expect((await tt({ actorKind: 'orchestrator', gateSummaryHash: good.summaryHash, reason: 'gates_passed' })).code).toBe(OK);
    expect(await h.call(work, 'ValidateFencing', { tenantId: h.tenantA, taskId: tasks.T1, fencingToken: token })).toEqual({ valid: false }); // lease released
    const task = (await h.inject('GET', `/v1/tasks/${tasks.T1}`, { token: 'tokA' })).json;
    expect(task).toMatchObject({ status: 'completed', verificationStatus: 'verified', lease: null });
    const bundle = structToJson(await h.call(evidence, 'Bundle', { scope: scope(), taskId: tasks.T1 }));
    expect(bundle).toMatchObject({ taskId: tasks.T1, tier: 'T1' });
  });

  it('harness evidence envelopes: check_result → typed evidence bound to the task + spec-qualified AC; check ids as EvaluateGates gates', async () => {
    const harness = (kind: string, data: Record<string, unknown>) => h.call(evidence, 'Record', { scope: scope(), evidence: jsonToStruct({
      kind, task_id: tasks.T2, work_item_id: wi, contract_hash: 'ch1', produced_by: 'harness', session_id: 'hs_1', agent_run_id: 'ar_1', data, at: '2026-12-01T00:00:00Z' }) });
    // nothing recorded yet: not_run ≠ passed
    const none = await h.call(evidence, 'EvaluateGates', { scope: scope(), taskId: tasks.T2, gates: ['lint', 'unit:AC-1'] });
    expect(none.allPassed).toBe(false);
    expect(none.gates.map((g: { status: string }) => g.status)).toEqual(['not_run', 'not_run']);
    expect((await harness('sandbox_attestation', { attestation_digest: 'd1', driver: 'docker' })).evidenceId).toMatch(/^ev_/);
    await harness('check_result', { check_id: 'lint', result: 'passed', tool_call_id: 'c1', capability: 'test.run', output_digest: 'o1' });
    await harness('check_result', { check_id: 'typecheck', result: 'passed', tool_call_id: 'c2', capability: 'test.run', output_digest: 'o2' });
    const unit = await harness('check_result', { check_id: 'unit:AC-1', result: 'failed', tool_call_id: 'c3', capability: 'test.run', output_digest: 'o3' });
    const ev = (await h.inject('GET', `/v1/evidence/${unit.evidenceId}`, { token: 'tokA' })).json;
    expect(ev).toMatchObject({ method: 'unit_test', result: 'failed', authority: 'our_run', subject: { kind: 'task', id: tasks.T2 } });
    expect(JSON.stringify(ev.bindings)).toContain('spec_ext:AC-1');
    const mixed = await h.call(evidence, 'EvaluateGates', { scope: scope(), taskId: tasks.T2, gates: ['lint', 'unit:AC-1', 'check:typecheck'] });
    expect(mixed.gates.map((g: { gate: string; status: string }) => `${g.gate}=${g.status}`)).toEqual(['lint=passed', 'unit:AC-1=failed', 'typecheck=passed']);
    expect(mixed.allPassed).toBe(false);
    await harness('check_result', { check_id: 'unit:AC-1', result: 'passed', tool_call_id: 'c4', capability: 'test.run', output_digest: 'o4' });
    const g = await h.call(evidence, 'EvaluateGates', { scope: scope(), taskId: tasks.T2, gates: ['G2', 'G3', 'unit:AC-1'] });
    expect(g.gates.map((x: { gate: string; status: string }) => `${x.gate}=${x.status}`)).toEqual(['G2=passed', 'G3=passed', 'unit:AC-1=passed']);
    expect(g.allPassed).toBe(true);
    // check ids need a task
    await expect(h.call(evidence, 'EvaluateGates', { scope: scope(), workItemId: wi, gates: ['lint'] })).rejects.toBeDefined();
  });

  it('InboxService: wi: questions, escalation by work item id, SE4 + two-person approval decided by two humans', async () => {
    const q = await h.call(inbox, 'Ask', { scope: scope(), taskId: `wi:${wi}`, question: 'Email or SMS?', options: ['email', 'sms'], recommended: 'email', slaMinutes: 30 });
    const list = (await h.inject('GET', '/v1/inbox?kind=question', { token: 'tokA' })).json.items;
    expect(list.find((i: { inboxItemId: string }) => i.inboxItemId === q.inboxItemId)).toMatchObject({ workItemId: wi, question: { recommendedOptionId: 'email' } });
    expect((await h.inject('POST', `/v1/inbox/${q.inboxItemId}:decide`, { token: 'tokA', body: { decision: 'answer', optionId: 'sms' } })).json).toMatchObject({ status: 'decided' });
    expect(h.orchestrator.signals.at(-1)).toMatchObject({ name: 'answer', payload: { optionId: 'sms' } });
    const esc = await h.call(inbox, 'Escalate', { scope: scope(), taskId: wi, reason: 'G1 failed twice', diagnosis: jsonToStruct({ gaps: ['x'] }) });
    expect(esc.inboxItemId).toMatch(/^q_/);

    const ap = await h.call(inbox, 'RequestApproval', { scope: scope(), workItemId: wi, action: `release:${wi}`, sideEffectClass: 'SIDE_EFFECT_CLASS_SE4', package: jsonToStruct({ tier: 'T1', plan_hash: 'ph1', two_person_rule: true }), slaMinutes: 60 });
    const item = (await h.inject('GET', '/v1/inbox?kind=approval', { token: 'tokA' })).json.items.find((i: { inboxItemId: string }) => i.inboxItemId === ap.inboxItemId);
    expect(item).toMatchObject({ requiresTwoPerson: true, approval: { sideEffectClass: 'SE4' } });
    expect((await h.inject('POST', `/v1/inbox/${ap.inboxItemId}:decide`, { token: 'tokV', body: { decision: 'approve', rationale: 'ok' } })).status).toBe(403);
    const first = await h.inject('POST', `/v1/inbox/${ap.inboxItemId}:decide`, { token: 'tokC', body: { decision: 'approve', rationale: 'diff reviewed' } });
    expect(first.json).toMatchObject({ status: 'open', awaitingSecondApprover: true });
    expect((await h.inject('POST', `/v1/inbox/${ap.inboxItemId}:decide`, { token: 'tokC', body: { decision: 'approve', rationale: 'again' } })).status).toBe(403);
    const second = await h.inject('POST', `/v1/inbox/${ap.inboxItemId}:decide`, { token: 'tokD', body: { decision: 'approve', rationale: 'agree' } });
    expect(second.json).toMatchObject({ status: 'decided', awaitingSecondApprover: false });
    expect(h.orchestrator.signals.at(-1)).toMatchObject({ name: 'approval_decided', payload: { decision: 'approved' } });
    expect((await h.call(inbox, 'RecordIntervention', jsonToStruct({ tenant_id: h.tenantA, work_item_id: wi, type: 'steering', reason_code: 'SPEED', actor: 'user:ann' }))).code).toBe(OK);
    expect((await h.call(inbox, 'RecordIntervention', jsonToStruct({ tenant_id: h.tenantA, work_item_id: wi, type: 'nope', reason_code: 'SPEED', actor: 'x' }))).code).toBe('ERROR_CODE_BAD_INPUT');
  });

  it('PolicyService: compound shell denied via the guard; decision logged; unknown ask → NOT_FOUND with details', async () => {
    const d = await h.call(policy, 'Evaluate', {
      phase: 'TOOL_CALL', scope: scope(), sessionId: 'sess-1', taskId: tasks.T1, autonomy: 'AUTONOMY_LEVEL_L2', riskTier: 'RISK_TIER_T1', capability: 'shell.exec', action: 'exec', resource: 'shell',
      args: jsonToStruct({ command: 'npm test && rm -rf /' }), effects: ['launches_process'], sideEffectClass: 'SIDE_EFFECT_CLASS_SE2',
    });
    expect(d).toMatchObject({ verdict: 'deny', decidedBy: 'DECIDED_BY_RULE', bundleVersion: expect.stringMatching(/^msn-default@/) });
    const dec = (await h.inject('GET', '/v1/policies/msn-default/decisions?sessionId=sess-1', { token: 'tokA' })).json.items;
    expect(dec[0]).toMatchObject({ decisionId: d.decisionId, verdict: 'deny' });
    const e = await h.call(policy, 'ResolveAsk', { tenantId: h.tenantA, decisionId: 'pd_missing', approved: true, approver: 'user:ann' }).catch((x) => x);
    expect((e as grpc.ServiceError).code).toBe(5);
    expect(errOf(e).error).toMatchObject({ code: 14 });
  });

  it('tenant isolation over gRPC: another tenant cannot read or claim', async () => {
    const e = await h.call(work, 'GetWorkItem', { tenantId: h.tenantB, workItemId: wi }).catch((x) => x);
    expect((e as grpc.ServiceError).code).toBe(5);
    const c = await h.call(work, 'ClaimTask', { tenantId: h.tenantB, taskId: tasks.T2, holder: 'x', ttlSec: 30 }).catch((x) => x);
    expect((c as grpc.ServiceError).code).toBe(5);
  });
});
