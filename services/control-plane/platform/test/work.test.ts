import { describe, expect, it } from 'vitest';
import { isPlatformError } from '../src/common/errors.js';
import { checkTaskTransition, checkWorkItemTransition } from '../src/work/state-machines.js';
import { evaluateGateSummary, gateSummaryHash } from '../src/work/gate-summary.js';
import { computeProfileHash, sealDescriptor, validateDescriptor } from '../src/work/descriptor.js';
import { BudgetManager, InMemoryBudgetStore } from '../src/work/budget.js';
import { assessRisk } from '../src/work/work-items.service.js';
import { orchestratorPlanToDescriptor } from '../src/lifecycle/lifecycle.service.js';
import { descriptor, passingSummary, specBody, workWorld } from './helpers.js';

const orch = { kind: 'orchestrator' as const, id: 'temporal' };

async function toVerifying(w: Awaited<ReturnType<typeof workWorld>>) {
  const { task, lease } = await w.workflows.claimTask(w.tenantId, w.impl.taskId, 'worker-1');
  await w.workflows.transitionTask(w.tenantId, task.taskId, 'running', { actor: { kind: 'harness', id: 'h' }, fencingToken: lease.fencingToken });
  await w.workflows.transitionTask(w.tenantId, task.taskId, 'verifying', { actor: { kind: 'harness', id: 'h' }, fencingToken: lease.fencingToken, completionGuardPassed: true });
  return lease;
}

describe('INVARIANT: task → completed only by the orchestrator with a passing gate summary', () => {
  const view = { status: 'verifying' as const, attempt: 0, maxAttempts: 3 };
  it('rejects agents, the harness, humans and the system', () => {
    for (const kind of ['agent', 'harness', 'human', 'system'] as const) {
      const r = checkTaskTransition(view, 'completed', { actor: { kind, id: 'x' }, gateSummary: passingSummary() });
      expect(r).toMatchObject({ ok: false, error: 'ACTOR_NOT_ALLOWED' });
    }
  });
  it('rejects the orchestrator without a gate summary or with a failing / blocked / stale gate', () => {
    expect(checkTaskTransition(view, 'completed', { actor: orch }).ok).toBe(false);
    for (const status of ['failed', 'blocked', 'stale'] as const) {
      const s = { requiredGates: ['G2' as const], results: [{ gate: 'G2' as const, status, gateResultId: 'g' }] };
      expect(checkTaskTransition(view, 'completed', { actor: orch, gateSummary: s })).toMatchObject({ ok: false, error: 'GUARD_FAILED' });
    }
  });
  it('a missing required gate blocks; waived counts only with a waiver approval id', () => {
    expect(evaluateGateSummary({ requiredGates: ['G2', 'G3'], results: [{ gate: 'G2', status: 'passed', gateResultId: 'a' }] })).toMatchObject({ passed: false, missing: ['G3'] });
    expect(evaluateGateSummary({ requiredGates: ['G2'], results: [{ gate: 'G2', status: 'waived', gateResultId: 'a' }] }).passed).toBe(false);
    expect(evaluateGateSummary({ requiredGates: ['G2'], results: [{ gate: 'G2', status: 'waived', gateResultId: 'a', waiverApprovalId: 'ap_1' }] }).passed).toBe(true);
    expect(evaluateGateSummary({ requiredGates: [], results: [] }).passed).toBe(false);
  });
  it('accepts the orchestrator with passing gates; the store also refuses completed without a summary', async () => {
    const w = await workWorld();
    await toVerifying(w);
    await expect(w.workflows.transitionTask(w.tenantId, w.impl.taskId, 'completed', { actor: { kind: 'agent', id: 'llm' }, gateSummary: passingSummary() })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(w.workflows.transitionTask(w.tenantId, w.impl.taskId, 'completed', { actor: orch })).rejects.toMatchObject({ code: 'BAD_INPUT', reason: 'GUARD_FAILED' });
    const done = await w.workflows.transitionTask(w.tenantId, w.impl.taskId, 'completed', { actor: orch, gateSummary: passingSummary() });
    expect(done).toMatchObject({ status: 'completed', verificationStatus: 'verified' });
    expect(await w.workflows.lease(w.tenantId, w.impl.taskId)).toBeNull(); // lease released on completion
    await expect(w.store.runInTx(w.tenantId, (ctx) => w.store.updateTask(ctx, w.qa.taskId, 'pending', { status: 'completed' }, new Date().toISOString()))).rejects.toThrow(/store invariant/);
  });
  it('gate summary hash ignores evaluatedAt but changes with any gate status', () => {
    const a = passingSummary();
    expect(gateSummaryHash({ ...a, evaluatedAt: '2026-01-01T00:00:00Z' })).toBe(gateSummaryHash(a));
    expect(gateSummaryHash({ ...a, results: a.results.map((r, i) => (i ? r : { ...r, status: 'blocked' as const })) })).not.toBe(gateSummaryHash(a));
  });
});

describe('leases + fencing tokens', () => {
  it('tokens are monotonically increasing; a reclaimed lease invalidates the old token', async () => {
    const w = await workWorld();
    const first = await w.workflows.claimTask(w.tenantId, w.impl.taskId, 'worker-1', 1000);
    await expect(w.workflows.claimTask(w.tenantId, w.impl.taskId, 'worker-2')).rejects.toMatchObject({ code: 'BUSY', reason: 'LEASE_HELD' });
    const renewed = await w.workflows.claimTask(w.tenantId, w.impl.taskId, 'worker-1', 5000);
    expect(renewed.lease.fencingToken).toBe(first.lease.fencingToken);
    w.clock.advance(10_000);
    const second = await w.workflows.claimTask(w.tenantId, w.impl.taskId, 'worker-2');
    expect(second.lease.fencingToken).toBeGreaterThan(first.lease.fencingToken);
    await expect(w.leases.validateFencing(w.tenantId, w.impl.taskId, first.lease.fencingToken)).rejects.toMatchObject({ code: 'STALE_FENCING_TOKEN' });
    await expect(w.workflows.transitionTask(w.tenantId, w.impl.taskId, 'running', { actor: { kind: 'harness', id: 'h' }, fencingToken: first.lease.fencingToken })).rejects.toMatchObject({ code: 'BAD_INPUT' });
    await w.workflows.transitionTask(w.tenantId, w.impl.taskId, 'running', { actor: { kind: 'harness', id: 'h' }, fencingToken: second.lease.fencingToken });
  });
  it('after an outage the lease owner can still move its task out of execution with its own expired token', async () => {
    const w = await workWorld();
    const first = await w.workflows.claimTask(w.tenantId, w.impl.taskId, 'orch-1', 1000);
    w.clock.advance(10_000); // lease expired (runner / orchestrator unreachable)
    const token = first.lease.fencingToken;
    // results from a dead lease are still refused …
    await expect(w.workflows.transitionTask(w.tenantId, w.impl.taskId, 'running', { actor: orch, fencingToken: token })).rejects.toMatchObject({ code: 'STALE_FENCING_TOKEN' });
    await expect(w.workflows.transitionTask(w.tenantId, w.impl.taskId, 'recovering', { actor: { kind: 'harness', id: 'h' }, fencingToken: token, reason: 'lease_expired' })).rejects.toBeDefined();
    // … but recovery with the current (expired) token works and frees the task for a new lease with a larger token
    const rec = await w.workflows.transitionTask(w.tenantId, w.impl.taskId, 'recovering', { actor: orch, fencingToken: token, reason: 'lease_expired' });
    expect(rec.status).toBe('recovering');
    const again = await w.workflows.claimTask(w.tenantId, w.impl.taskId, 'orch-1');
    expect(again.lease.fencingToken).toBeGreaterThan(token);
    // a superseded token stays refused, even for leaving execution
    await expect(w.workflows.transitionTask(w.tenantId, w.impl.taskId, 'cancelled', { actor: orch, fencingToken: token, reason: 'cancelled' })).rejects.toMatchObject({ code: 'STALE_FENCING_TOKEN' });
  });
  it('harness writes must carry the current fencing token', async () => {
    const w = await workWorld();
    const lease = await toVerifying(w);
    await expect(w.workflows.transitionTask(w.tenantId, w.impl.taskId, 'needs_fix', { actor: { kind: 'harness', id: 'h' } })).rejects.toBeDefined();
    expect(lease.fencingToken).toBeGreaterThan(0);
  });
  it('a pending task can be claimed only once its predecessors completed', async () => {
    const w = await workWorld();
    await expect(w.workflows.claimTask(w.tenantId, w.qa.taskId, 'worker-1')).rejects.toMatchObject({ code: 'BAD_INPUT' });
    const r = await w.workflows.claimTask(w.tenantId, w.impl.taskId, 'worker-1');
    expect(r.task.status).toBe('leased');
  });
  it('repair re-lease from needs_fix issues a NEW token and counts the attempt', async () => {
    const w = await workWorld();
    const lease = await toVerifying(w);
    await w.workflows.transitionTask(w.tenantId, w.impl.taskId, 'needs_fix', { actor: orch, gateSummary: { requiredGates: ['G2'], results: [{ gate: 'G2', status: 'failed', gateResultId: 'x' }] } });
    const again = await w.workflows.claimTask(w.tenantId, w.impl.taskId, 'worker-1');
    expect(again.lease.fencingToken).toBeGreaterThan(lease.fencingToken);
    expect(again.task).toMatchObject({ status: 'leased', attempt: 1 });
  });
});

describe('work item state machine', () => {
  it('clarifying → specified needs a passing G1; agents cannot move work items', () => {
    expect(checkWorkItemTransition('clarifying', 'specified', { actor: orch })).toMatchObject({ ok: false, error: 'GUARD_FAILED' });
    expect(checkWorkItemTransition('clarifying', 'specified', { actor: orch, gateSummary: { requiredGates: ['G1'], results: [{ gate: 'G1', status: 'passed', gateResultId: 'g' }] } }).ok).toBe(true);
    expect(checkWorkItemTransition('intake', 'discovery', { actor: { kind: 'agent', id: 'x' } })).toMatchObject({ ok: false, error: 'ACTOR_NOT_ALLOWED' });
    expect(checkWorkItemTransition('releasing', 'done', { actor: orch, gateSummary: { requiredGates: ['G6'], results: [{ gate: 'G6', status: 'passed', gateResultId: 'g' }] } })).toMatchObject({ ok: false });
  });
  it('humans must explain a cancellation; the orchestrator reason code suffices', () => {
    expect(checkWorkItemTransition('in_progress', 'cancelled', { actor: { kind: 'human', id: 'a' } }).ok).toBe(false);
    expect(checkWorkItemTransition('in_progress', 'cancelled', { actor: orch }).ok).toBe(true);
  });
  it('releasing / rolled_back can be cancelled under the same rules (human with a note, or the orchestrator)', () => {
    for (const from of ['releasing', 'rolled_back'] as const) {
      expect(checkWorkItemTransition(from, 'cancelled', { actor: { kind: 'human', id: 'a' } })).toMatchObject({ ok: false, error: 'GUARD_FAILED' });
      expect(checkWorkItemTransition(from, 'cancelled', { actor: { kind: 'human', id: 'a' }, note: 'abandoned' }).ok).toBe(true);
      expect(checkWorkItemTransition(from, 'cancelled', { actor: orch }).ok).toBe(true);
      expect(checkWorkItemTransition(from, 'cancelled', { actor: { kind: 'agent', id: 'x' }, note: 'n' })).toMatchObject({ ok: false, error: 'ACTOR_NOT_ALLOWED' });
    }
    expect(checkWorkItemTransition('done', 'cancelled', { actor: orch }).ok).toBe(false);
  });
});

describe('specs + amendment ledger', () => {
  it('changing an approved AC requires an amendment; agents cannot approve', async () => {
    const w = await workWorld();
    const v2 = await w.specs.createVersion(w.tenantId, w.spec.specId, specBody(['AC-1', 'AC-2']), { kind: 'human', id: 'ann' });
    const changed = specBody(['AC-1']);
    changed.acceptanceCriteria[0]!.statement = 'different';
    await expect(w.specs.updateDraft(w.tenantId, w.spec.specId, v2.version, changed)).rejects.toMatchObject({ reason: 'MISSING_AMENDMENT' });
    const { amendment } = await w.specs.amendAcceptanceCriterion(w.tenantId, w.spec.specId, { acId: 'AC-1', after: { ...specBody().acceptanceCriteria[0]!, statement: 'AC-1 v2', verificationMethods: ['unit_test'], minProofLevel: 'P2' } as never, reason: 'clarified', approvedBy: 'user:bob' });
    expect(amendment).toMatchObject({ kind: 'modified', fromVersion: 1, toVersion: 2 });
    expect(amendment.beforeText).toContain('AC-1 holds');
    await w.specs.submitForReview(w.tenantId, w.spec.specId, 2, { kind: 'human', id: 'ann' });
    await expect(w.specs.approve(w.tenantId, w.spec.specId, 2, { kind: 'agent', id: 'llm' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect((await w.specs.approve(w.tenantId, w.spec.specId, 2, { kind: 'human', id: 'bob' })).status).toBe('approved');
  });
  it('plans require an approved spec', async () => {
    const w = await workWorld();
    const wi2 = await w.workItems.create(w.tenantId, { projectId: 'p1', kind: 'bug', title: 'x', createdBy: 'user:a' }, { kind: 'human', id: 'a' });
    const v = await w.specs.createSpec(w.tenantId, { workItemId: wi2.workItemId, lifecycleMode: 'spec_first', body: specBody(), createdBy: { kind: 'human', id: 'a' } });
    await expect(w.workflows.upsertPlan(w.tenantId, descriptor(w.tenantId, wi2.workItemId, v.specId), orch)).rejects.toMatchObject({ code: 'BLOCKED_SPEC' });
  });
});

describe('descriptor validation & sealing', () => {
  const base = descriptor('t', 'wi', 's');
  it('detects cycles, unknown deps and join arity', () => {
    const cyc = { ...base, nodes: base.nodes.map((n) => (n.id === 'impl' ? { ...n, dependsOn: ['qa'] } : n)) };
    expect(validateDescriptor(cyc).errors.map((e) => e.code)).toContain('CYCLE');
    expect(validateDescriptor({ ...base, nodes: [{ ...base.nodes[0]!, dependsOn: ['nope'] }] }).errors[0]!.code).toBe('UNKNOWN_DEPENDENCY');
    expect(validateDescriptor(base, { knownAcceptanceIds: ['AC-9'] }).errors[0]!.code).toBe('UNKNOWN_ACCEPTANCE_REF');
  });
  it('sealing is deterministic and an edited sealed plan is rejected', () => {
    const s = sealDescriptor(base);
    expect(s.profileHash).toBe(computeProfileHash(base));
    expect(() => sealDescriptor({ ...s, nodes: s.nodes.map((n) => ({ ...n, title: 'edited' })) })).toThrow(/profileHash mismatch/);
  });
  it('translates a Go orchestrator plan', () => {
    const d = orchestratorPlanToDescriptor('t', 'wi_1', { spec_id: 'spec_x', spec_version: 2 }, [
      { id: 'T1', role: 'developer', title: 'impl', side_effect_class: 'SE2', acceptance_refs: ['AC-1'], budget: { tokens: 10, repair_loops: 4 } },
      { id: 'T2', role: 'mobile', title: 'ui', depends_on: ['T1'], side_effect_class: 'SE0' },
      { id: 'T3', role: 'frontend', title: 'web ui', depends_on: ['T1'], side_effect_class: 'SE1' },
    ]);
    expect(validateDescriptor(d).ok).toBe(true);
    // an unknown role falls back to the developer (role kept in the title); the specialist roles are known
    expect(d.nodes[1]).toMatchObject({ role: 'developer', title: '[mobile] ui', effectPolicy: { kind: 'side_effect_free' } });
    expect(d.nodes[2]).toMatchObject({ role: 'frontend', title: 'web ui' });
    expect(d.nodes[0]).toMatchObject({ maxAttempts: 4, budget: { tokens: 10 } });
  });
});

describe('budgets (ask at 80%, deny beyond usable, reserve for wrap-up)', () => {
  it('checks every ancestor and keeps the reserve', async () => {
    const b = new BudgetManager(new InMemoryBudgetStore());
    await b.define('t1', { scope: { kind: 'tenant', id: 't1' }, limits: { usd: 100 } });
    await b.define('t1', { scope: { kind: 'task', id: 'task1' }, parent: { kind: 'tenant', id: 't1' }, limits: { usd: 10 }, reservePct: 10 });
    expect((await b.charge('t1', { kind: 'task', id: 'task1' }, { usd: 5 })).verdict).toBe('ok');
    expect((await b.charge('t1', { kind: 'task', id: 'task1' }, { usd: 2.5 })).verdict).toBe('ask');
    const denied = await b.charge('t1', { kind: 'task', id: 'task1' }, { usd: 2 });
    expect(denied).toMatchObject({ verdict: 'deny', applied: false });
    expect((await b.charge('t1', { kind: 'task', id: 'task1' }, { usd: 2 }, { wrapUp: true })).verdict).toBe('ok');
    await expect(b.define('t1', { scope: { kind: 'task', id: 'x' }, limits: {} })).rejects.toMatchObject({ code: 'BAD_INPUT' });
  });
});

describe('risk assessment', () => {
  it('raises the tier from touched paths, never lowers the project floor', () => {
    expect(assessRisk({ kind: 'feature', touchedPaths: ['src/auth/login.ts'] }).tier).toBe('T3');
    expect(assessRisk({ kind: 'chore', touchedPaths: ['README.md'], floor: 'T2' }).tier).toBe('T2');
    expect(assessRisk({ kind: 'incident' }).tier).toBe('T2');
  });
});

it('errors are PlatformErrors', () => { expect(isPlatformError(new Error('x'))).toBe(false); });

describe('re-plan / rework supersede a started plan (plan_round)', () => {
  it('a plan round > 0 gets its own id; the old started plan is superseded (cancelled), never rewritten', async () => {
    const w = await workWorld();
    await w.workflows.claimTask(w.tenantId, w.impl.taskId, 'worker-1'); // the round-0 plan started
    const next = descriptor(w.tenantId, w.wi.workItemId, w.spec.specId, 1, { workflowId: `wf_${w.wi.workItemId}_r1`, nodes: descriptor(w.tenantId, w.wi.workItemId, w.spec.specId).nodes.map((n) => ({ ...n, title: `${n.title} v2` })) });
    await expect(w.workflows.upsertPlan(w.tenantId, next, orch)).rejects.toMatchObject({ code: 'BUSY' });
    const r = await w.workflows.upsertPlan(w.tenantId, next, orch, { supersede: true });
    expect(r.changed).toBe(true);
    expect(r.workflow.workflowId).toBe(`wf_${w.wi.workItemId}_r1`);
    expect((await w.workflows.getWorkflow(w.tenantId, `wf_${w.wi.workItemId}`))?.status).toBe('cancelled');
    expect((await w.workflows.workflowOfWorkItem(w.tenantId, w.wi.workItemId))?.workflowId).toBe(`wf_${w.wi.workItemId}_r1`);
  });
  it('orchestrator plans carry their round in the plan id', () => {
    const tasks = [{ id: 'T1', role: 'developer', title: 'impl' }];
    expect(orchestratorPlanToDescriptor('t', 'wi_1', {}, tasks).workflowId).toBe('wf_wi_1');
    expect(orchestratorPlanToDescriptor('t', 'wi_1', { plan_round: 2 }, tasks).workflowId).toBe('wf_wi_1_r2');
  });
});

describe('verifying → awaiting_approval requires the QA sign-off (GQ)', () => {
  const sys = { kind: 'orchestrator' as const, id: 'temporal' };
  it('qa_passed needs a passing GQ in the work-item gate summary', () => {
    expect(checkWorkItemTransition('verifying', 'awaiting_approval', { actor: sys, reason: 'qa_passed' })).toMatchObject({ ok: false, error: 'GUARD_FAILED' });
    const gq = { requiredGates: ['GQ' as const], results: [{ gate: 'GQ' as const, status: 'passed' as const, gateResultId: 'gr_q' }] };
    expect(checkWorkItemTransition('verifying', 'awaiting_approval', { actor: sys, reason: 'qa_passed', gateSummary: gq }).ok).toBe(true);
    const blocked = { requiredGates: ['GQ' as const], results: [{ gate: 'GQ' as const, status: 'blocked' as const, gateResultId: 'gr_q' }] };
    expect(checkWorkItemTransition('verifying', 'awaiting_approval', { actor: sys, reason: 'qa_passed', gateSummary: blocked }).ok).toBe(false);
  });
});
