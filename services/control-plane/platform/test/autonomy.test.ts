/** Autonomy by decision class ("Human as Requester"): classification, policy verdicts, GQ PR policy, autopilot in requester mode. */
import { describe, expect, it } from 'vitest';
import type { Approval } from '../src/common/contracts.js';
import { ManualClock } from '../src/common/util.js';
import { CollectingEventSink } from '../src/events/sink.js';
import { buildQaReport, PR_POLICY_RULE, type QaTask } from '../src/evidence/qa-report.js';
import type { ResultPrEvidence } from '../src/evidence/pr-evidence.js';
import { AutopilotDecider } from '../src/inbox/autopilot.js';
import { InboxService } from '../src/inbox/inbox.service.js';
import { InMemoryInboxStore } from '../src/inbox/stores.js';
import { LifecycleService } from '../src/lifecycle/lifecycle.service.js';
import { AUTONOMY_TABLE, classifyApproval, classifyEscalation, classifyQuestion, decideApproval, decideQuestion, type AutonomyContext } from '../src/project-runs/autonomy.js';
import type { NewAutonomyDecision } from '../src/project-runs/store.js';
import { decisionIdOf } from '../src/project-runs/store.js';
import { ruleEstimate, prdSummary, principalOfRef } from '../src/project-runs/project-runs.service.js';
import { InMemoryWorkStore } from '../src/work/memory-store.js';
import { WorkItemService } from '../src/work/work-items.service.js';
import { uniqueTenant } from './helpers.js';

const req: AutonomyContext = { mode: 'requester', projectId: 'p1', level: 'story', prdConfirmed: true, runId: 'prun_1', epicId: 'E1', onBehalfOf: 'user:ann', tier: 'T2' };
const sup: AutonomyContext = { ...req, mode: 'supervised' };

describe('classifyApproval', () => {
  it.each([
    // SDLC stage gates: always the requester (wil-stage-gates)
    ['plan:wi1', 'SE0', undefined, 'business_critical', 'requirements'],
    ['qa_signoff:wi1', 'SE0', undefined, 'business_critical', 'requirements'],
    ['design_review:wi1', 'SE1', undefined, 'business_critical', 'requirements'],
    ['development_review:wi1', 'SE0', undefined, 'business_critical', 'requirements'],
    ['deploy:rel1:staging', 'SE2', undefined, 'reversible_technical', undefined],
    ['deploy:rel1:production', 'SE2', undefined, 'business_critical', 'production_release'],
    ['deploy:rel1:prod', 'SE2', undefined, 'business_critical', 'production_release'],
    ['project.prd:E1', 'SE2', undefined, 'business_critical', 'requirements'],
    ['project.budget:E1:1', 'SE3', undefined, 'business_critical', 'financial'],
    ['project.backlog_accept:E1:story', 'SE1', undefined, 'reversible_technical', undefined],
    ['release:wi1', 'SE3', 'T3', 'business_critical', 'production_release'],
    ['release:wi1', 'SE2', 'T0', 'business_critical', 'production_release'],
    ['merge:wi1', 'SE2', 'T2', 'reversible_technical', undefined],
    ['anything', 'SE4', undefined, 'business_critical', 'irreversible_data'],
  ] as const)('%s (%s, %s) → %s/%s', (action, se, tier, cls, subtype) => {
    const c = classifyApproval({ action, sideEffectClass: se, ...(tier ? { tier } : {}) });
    expect(c.decisionClass).toBe(cls);
    expect(c.subtype).toBe(subtype);
  });
  it('two-person rule is always business critical', () => {
    expect(classifyApproval({ action: 'plan:x', sideEffectClass: 'SE0', twoPersonRule: true }).decisionClass).toBe('business_critical');
  });
});

describe('decideApproval / decideQuestion', () => {
  it('supervised never decides by policy', () => {
    expect(decideApproval(sup, { action: 'plan:wi1', sideEffectClass: 'SE0' }).auto).toBe(false);
    expect(decideQuestion(sup, { question: 'Which DB?' }).auto).toBe(false);
  });
  it('requester decides technical items, never business-critical ones', () => {
    expect(decideApproval(req, { action: 'plan:wi1', sideEffectClass: 'SE0' })).toMatchObject({ auto: false, rule: 'sdlc_stage_gate_requester' });
    expect(decideApproval(req, { action: 'deploy:r:staging', sideEffectClass: 'SE2' })).toMatchObject({ auto: true });
    expect(decideApproval(req, { action: 'deploy:r:production', sideEffectClass: 'SE2' })).toMatchObject({ auto: false, classification: { subtype: 'production_release' } });
    expect(decideApproval(req, { action: 'project.prd:E1', sideEffectClass: 'SE2' }).auto).toBe(false);
    expect(decideApproval(req, { action: 'waive:finding', sideEffectClass: 'SE2' })).toMatchObject({ auto: false, classification: { subtype: 'security_risk' } });
  });
  it('story spec approval is a stage gate: the requester decides even after the PRD was confirmed', () => {
    expect(decideApproval(req, { action: 'spec:wi1', sideEffectClass: 'SE0' })).toMatchObject({ auto: false, rule: 'sdlc_stage_gate_requester' });
    expect(decideApproval({ ...req, prdConfirmed: false }, { action: 'spec:wi1', sideEffectClass: 'SE0' }).auto).toBe(false);
  });
  it('questions: business ones (EN + VI) stay with the requester, technical ones are answered', () => {
    expect(decideQuestion(req, { question: 'Which database engine should we use?' }).auto).toBe(true);
    expect(decideQuestion(req, { question: 'What is the monthly budget for hosting?' }).auto).toBe(false);
    expect(decideQuestion(req, { question: 'Chi phí license tối đa là bao nhiêu?' }).auto).toBe(false);
    expect(classifyQuestion({ question: 'Pricing tiers?' }).decisionClass).toBe('business_critical');
  });
  it('escalations: budget → financial, policy → security risk, else bounded technical retry', () => {
    expect(classifyEscalation({ reason: 'budget exceeded', source: 'budget' }).subtype).toBe('financial');
    expect(classifyEscalation({ reason: 'gate G2 failed', source: 'repair_limit' }).decisionClass).toBe('reversible_technical');
  });
  it('the policy table lists every class', () => {
    const classes = new Set(AUTONOMY_TABLE.map((r) => r.decisionClass));
    expect(classes).toEqual(new Set(['routine_technical', 'reversible_technical', 'business_critical']));
  });
  it('decision ids are deterministic', () => {
    const d = { projectId: 'p1', runId: 'r', workItemId: 'w', inboxItemId: 'i', action: 'plan:w', outcome: 'auto_approved' } as unknown as NewAutonomyDecision;
    expect(decisionIdOf(d)).toBe(decisionIdOf({ ...d }));
    expect(decisionIdOf(d)).toMatch(/^ad_[0-9a-f]{26}$/);
  });
});

describe('GQ result PR approvals in requester mode', () => {
  const NOW = new Date('2026-12-02T10:00:00Z');
  const pass = { status: 'passed' as const, evidenceIds: ['ev1'], reasons: [] };
  const dev = (over: Partial<QaTask> = {}): QaTask => ({ taskId: 't_1', role: 'developer', status: 'completed', acceptanceRefs: ['AC-1'], latestGates: { G1: pass, G2: pass, G3: pass, G4: pass, GD: pass }, ...over });
  const verifier = (over: Partial<QaTask> = {}): QaTask => ({ taskId: 't_v', role: 'verifier', status: 'completed', acceptanceRefs: ['AC-1'], latestGates: { G1: pass, G2: pass, G3: pass }, ...over });
  const signoff: Approval = { approvalId: 'ap', tenantId: 't', workItemId: 'wi1', action: 'qa_signoff:wi1', sideEffectClass: 'SE0', packageHash: 'h', requestedBy: 'orchestrator', approver: 'user:qa', decision: 'approved', requestedAt: NOW.toISOString(), expiresAt: '2027-01-01T00:00:00Z' };
  const ref = { repo: 'acme/app', number: 7, url: 'u', fetchedAt: NOW.toISOString() };
  const pr: ResultPrEvidence = {
    review: { ...ref, evidenceId: 'ev_pr', result: 'passed', state: 'open', headSha: 'a'.repeat(40), approvals: [], staleApprovals: [], changesRequested: [], requiredApprovals: 2 },
    ci: { ...ref, evidenceId: 'ev_ci', result: 'passed', headSha: 'a'.repeat(40), status: 'passed', checks: [{ name: 'build', state: 'passed' }] },
  };
  const qa = (tasks: QaTask[], mode?: 'supervised' | 'requester') => buildQaReport({ workItemId: 'wi1', tier: 'T2', tasks, findings: [], approvals: [signoff], now: NOW, pullRequest: pr, ...(mode ? { autonomyMode: mode } : {}) });

  it('supervised: missing human PR approvals block', () => {
    expect(qa([dev(), verifier()], 'supervised').verdict).toBe('blocked');
    expect(qa([dev(), verifier()]).verdict).toBe('blocked');
  });
  it('requester: AI review (G4) + verifier passed ⇒ approvals satisfied by policy', () => {
    const r = qa([dev(), verifier()], 'requester');
    expect(r.verdict).toBe('passed');
    expect(r.pullRequest.approvals).toMatchObject({ status: 'satisfied', policy: { rule: PR_POLICY_RULE } });
  });
  it('requester: no policy approval without the verifier', () => {
    expect(qa([dev(), verifier({ status: 'failed' })], 'requester').pullRequest.approvals.status).not.toBe('satisfied');
  });
});

describe('AutopilotDecider in requester mode', () => {
  async function world(ctx: AutonomyContext | null) {
    const clock = new ManualClock();
    const events = new CollectingEventSink();
    const inbox = new InboxService(new InMemoryInboxStore(), { clock, events });
    const workItems = new WorkItemService(new InMemoryWorkStore(), events, clock);
    const tenantId = uniqueTenant();
    const wi = await workItems.create(tenantId, { projectId: 'p1', kind: 'feature', title: 'Story', createdBy: 'user:ann' }, { kind: 'human', id: 'ann' });
    const signals: Array<{ name: string; payload: Record<string, unknown>; actor: string }> = [];
    const lifecycle = new LifecycleService({
      inbox, workItems, events,
      orchestrations: { get: async () => ({ workItemId: wi.workItemId, workflowId: 'wf', runId: 'r1', status: 'submitted' }) },
      orchestrator: { signal: async (_r: unknown, name: string, payload: Record<string, unknown>, actor: string) => { signals.push({ name, payload, actor }); } },
    } as never);
    const decisions: NewAutonomyDecision[] = [];
    const decider = new AutopilotDecider({ inbox, workItems, lifecycle, events, clock, graceSec: 0, maxRetries: 3,
      autonomy: { contextFor: async () => ctx, record: async (_t, d) => { decisions.push(d); } } });
    const common = { requestedBy: 'orchestrator', workItemId: wi.workItemId, projectId: 'p1' };
    const pkg = (action: string, se = 'SE1') => ({ action, sideEffectClass: se, impact: { summary: 'i', affectedComponents: [] }, evidenceIds: [], risk: { tier: 'T2' } });
    return { inbox, tenantId, wi, signals, decider, decisions, common, pkg, events };
  }

  it('decides technical approvals by policy and logs the decision; stage gates stay with the requester', async () => {
    const w = await world(req);
    const task = await w.inbox.requestApproval(w.tenantId, { ...w.common, package: w.pkg('task:T-1', 'SE0') });
    const [r] = await w.decider.sweep(w.tenantId);
    expect(r).toMatchObject({ itemId: task.item.itemId, outcome: 'decided' });
    expect(w.decisions).toEqual([expect.objectContaining({ outcome: 'auto_approved', decisionClass: 'routine_technical', mode: 'requester' })]);
    const plan = await w.inbox.requestApproval(w.tenantId, { ...w.common, package: w.pkg(`plan:${w.wi.workItemId}`, 'SE0') });
    await w.decider.sweep(w.tenantId);
    expect((await w.inbox.getItem(w.tenantId, plan.item.itemId)).status).toBe('open');
  });
  it('leaves business-critical items to the requester (asked_user logged once)', async () => {
    const w = await world(req);
    const prod = await w.inbox.requestApproval(w.tenantId, { ...w.common, package: w.pkg('deploy:rel1:production', 'SE2') });
    await w.decider.sweep(w.tenantId);
    await w.decider.sweep(w.tenantId);
    expect((await w.inbox.getItem(w.tenantId, prod.item.itemId)).status).toBe('open');
    expect(w.decisions.filter((d) => d.outcome === 'asked_user')).toHaveLength(1);
    expect(w.decisions[0]).toMatchObject({ decisionClass: 'business_critical', subtype: 'production_release' });
  });
  it('answers technical questions, keeps business questions open', async () => {
    const w = await world(req);
    const tech = await w.inbox.askQuestion(w.tenantId, { ...w.common, requestedBy: 'agent:dev', question: { question: 'Which DB engine?', options: [{ id: 'pg', label: 'PostgreSQL' }], recommendedOptionId: 'pg' } });
    const biz = await w.inbox.askQuestion(w.tenantId, { ...w.common, requestedBy: 'agent:dev', question: { question: 'What is the hosting budget?', options: [{ id: 'a', label: '$100' }], recommendedOptionId: 'a' } });
    await w.decider.sweep(w.tenantId);
    expect((await w.inbox.getItem(w.tenantId, tech.itemId)).status).not.toBe('open');
    expect((await w.inbox.getItem(w.tenantId, biz.itemId)).status).toBe('open');
  });
  it('supervised project without autopilot: nothing is decided', async () => {
    const w = await world(sup);
    const plan = await w.inbox.requestApproval(w.tenantId, { ...w.common, package: w.pkg(`plan:${w.wi.workItemId}`, 'SE0') });
    expect(await w.decider.sweep(w.tenantId)).toEqual([]);
    expect((await w.inbox.getItem(w.tenantId, plan.item.itemId)).status).toBe('open');
  });
});

describe('project-runs helpers', () => {
  it('rule estimate: Fibonacci points from acceptance criteria and size', () => {
    const small = ruleEstimate({ title: 'Login page', description: 'Simple' });
    const big = ruleEstimate({ title: 'Revenue report export', description: '- a\n- b\n- c\n- d\n' + 'x'.repeat(1500) });
    expect([1, 2, 3, 5, 8, 13]).toContain(small.points);
    expect(big.points).toBeGreaterThan(small.points);
    expect(big.hours).toBe(big.points * 4);
  });
  it('principal of a ref and bounded PRD summary', () => {
    expect(principalOfRef('user:ann')).toMatchObject({ id: 'ann', kind: 'human' });
    expect(principalOfRef('service:x')).toMatchObject({ kind: 'service' });
    expect(prdSummary({ spec_id: 'PRD-E1', goal: 'CRM', requirements: [1, 2], non_goals: ['x'] })).toMatchObject({ specId: 'PRD-E1', goal: 'CRM', nonGoals: ['x'] });
  });
});
