/** Autonomous incident recovery (monitoring/remediation.ts): gates, recovery verdict, PDP policy, act → verify → escalate (in-memory). */
import { describe, expect, it } from 'vitest';
import { FakeGuardClient } from '../src/clients/guard.client.js';
import { PlatformError } from '../src/common/errors.js';
import type { Principal } from '../src/common/tx.js';
import { ManualClock } from '../src/common/util.js';
import { CollectingEventSink } from '../src/events/sink.js';
import {
  AutoRemediationService, InMemoryRemediationStore, REMEDIATION_ACTOR, assessRecovery, atLeastSeverity, autoRollbackRequest, defaultSettings, evaluateRemediationGates,
  type GateEnv, type GateFacts, type RemediationFacts, type RemediationSettings,
} from '../src/monitoring/remediation.js';
import { InMemoryMonitoringStore } from '../src/monitoring/store.js';
import type { IncidentRecord, Rca, SignalRecord } from '../src/monitoring/types.js';
import { InMemoryDecisionLog } from '../src/policy/decision-log.js';
import { InMemoryPolicySettingsStore, PolicyService } from '../src/policy/policy.service.js';
import { InMemoryPolicyStateStore } from '../src/policy/state.js';

const T0 = '2026-12-01T12:00:00.000Z';
const rca = (over: Partial<Rca> = {}): Rca => ({
  suspectedCause: 'release 1.2.0 deployed 10 min before', evidence: [], suspectedReleaseId: 'rel_1', suspectedDeploymentId: 'dep_1', suspectedWorkItemIds: ['wi_1'],
  confidence: 0.9, recommendedAction: 'rollback', method: 'deterministic', computedAt: T0, ...over,
});
const incident = (over: Partial<IncidentRecord> = {}): IncidentRecord => ({
  incidentId: 'inc_1', tenantId: 't1', projectId: 'prj_1', environmentId: 'env_prod', releaseId: 'rel_1', deploymentId: 'dep_1', fingerprint: 'f'.repeat(64), title: 'API error rate on prod',
  status: 'open', severity: 'sev1', classification: 'error_rate', source: 'generic', signalCount: 3, firstSeenAt: T0, lastSeenAt: T0, acknowledgedAt: null, acknowledgedBy: null,
  mitigatedAt: null, resolvedAt: null, resolvedBy: null, resolution: null, rca: rca(), rollbackSuggested: true, bugWorkItemId: null, revision: 1, createdAt: T0, updatedAt: T0, ...over,
});
const env = (over: Partial<GateEnv> = {}): GateEnv & { projectId: string } => ({
  environmentId: 'env_prod', projectId: 'prj_1', name: 'production', kind: 'production', currentReleaseId: 'rel_1', currentDeploymentId: 'dep_1', protection: { freezeWindows: [] }, archived: false, ...over,
});
const settings = (over: Partial<RemediationSettings> = {}): RemediationSettings => ({ ...defaultSettings('env_prod', 'prj_1'), enabled: true, revision: 1, ...over });
const facts = (over: Partial<GateFacts> = {}): GateFacts => ({ incident: incident(), settings: settings(), env: env(), hasRollbackPlan: true, recentAttempts: 0, now: new Date(T0), ...over });
const failed = (f: GateFacts) => evaluateRemediationGates(f).gates.filter((g) => !g.passed).map((g) => g.gate);

describe('auto-remediation gates (pure)', () => {
  it('all gates pass ⇒ act', () => {
    const r = evaluateRemediationGates(facts());
    expect(r.outcome).toBe('act');
    expect(r.gates.every((g) => g.passed)).toBe(true);
  });
  it('per-environment opt-in: no settings row or disabled ⇒ skip (default off)', () => {
    expect(evaluateRemediationGates(facts({ settings: null })).outcome).toBe('skip');
    expect(failed(facts({ settings: settings({ enabled: false }) }))).toEqual(['opted_in']);
  });
  it('severity threshold (sev1 most severe)', () => {
    expect(atLeastSeverity('sev1', 'sev2')).toBe(true);
    expect(atLeastSeverity('sev3', 'sev2')).toBe(false);
    const f = facts({ incident: incident({ severity: 'sev3' }) });
    expect(failed(f)).toEqual(['severity']);
    expect(evaluateRemediationGates(f).outcome).toBe('skip');
    expect(evaluateRemediationGates(facts({ incident: incident({ severity: 'sev3' }), settings: settings({ minSeverity: 'sev3' }) })).outcome).toBe('act');
  });
  it('confidence threshold', () => {
    expect(failed(facts({ incident: incident({ rca: rca({ confidence: 0.7 }) }) }))).toEqual(['confidence']);
    expect(evaluateRemediationGates(facts({ incident: incident({ rca: rca({ confidence: 0.7 }) }), settings: settings({ minConfidence: 0.7 }) })).outcome).toBe('act');
  });
  it('RCA must name a release that is still current on the environment', () => {
    expect(failed(facts({ incident: incident({ rca: rca({ suspectedReleaseId: null }) }) }))).toEqual(expect.arrayContaining(['rca_release', 'release_current']));
    expect(failed(facts({ incident: incident({ rca: null }) }))).toEqual(expect.arrayContaining(['rca_release', 'confidence']));
    expect(failed(facts({ env: env({ currentReleaseId: 'rel_0' }) }))).toEqual(['release_current']);
  });
  it('incident must be active; environment live; rollback plan executable', () => {
    expect(failed(facts({ incident: incident({ status: 'mitigated' }) }))).toEqual(['incident_active']);
    expect(failed(facts({ env: env({ archived: true }) }))).toEqual(['environment_live']);
    expect(failed(facts({ env: null }))).toEqual(expect.arrayContaining(['environment_live', 'release_current']));
    expect(failed(facts({ hasRollbackPlan: false }))).toEqual(['rollback_plan']);
  });
  it('freeze window conflict ⇒ block (qualifying candidate, not acted on)', () => {
    const f = facts({ env: env({ protection: { freezeWindows: [{ kind: 'once', start: '2026-12-01T00:00:00.000Z', end: '2026-12-02T00:00:00.000Z', reason: 'year-end' }] } }) });
    const r = evaluateRemediationGates(f);
    expect(r.outcome).toBe('block');
    expect(r.reasons.join()).toMatch(/freeze.*year-end/);
  });
  it('rate limit per environment window ⇒ block', () => {
    expect(evaluateRemediationGates(facts({ recentAttempts: 1 })).outcome).toBe('block');
    expect(evaluateRemediationGates(facts({ recentAttempts: 1, settings: settings({ maxPerWindow: 2 }) })).outcome).toBe('act');
  });
  it('a non-candidate failure wins over a blocking one (skip, not block)', () => {
    expect(evaluateRemediationGates(facts({ recentAttempts: 5, incident: incident({ severity: 'sev4' }) })).outcome).toBe('skip');
  });
});

describe('recovery verification (pure)', () => {
  const now = new Date('2026-12-01T12:10:00.000Z'); const verifyBy = '2026-12-01T12:15:00.000Z';
  const ok = { status: 'succeeded' as const, finishedAt: '2026-12-01T12:05:00.000Z', error: null };
  it('rollback failed ⇒ failed; still running ⇒ pending until the deadline', () => {
    expect(assessRecovery({ incidentStatus: 'open', rollback: { status: 'failed', finishedAt: null, error: 'boom' }, samples: [], verifyBy, now }).state).toBe('failed');
    expect(assessRecovery({ incidentStatus: 'open', rollback: { status: 'running', finishedAt: null, error: null }, samples: [], verifyBy, now }).state).toBe('pending');
    expect(assessRecovery({ incidentStatus: 'open', rollback: null, samples: [], verifyBy, now: new Date(verifyBy) }).state).toBe('failed');
  });
  it('recovered when the incident was mitigated, or every post-rollback sample is normal', () => {
    expect(assessRecovery({ incidentStatus: 'mitigated', rollback: ok, samples: [], verifyBy, now }).state).toBe('recovered');
    expect(assessRecovery({ incidentStatus: 'open', rollback: ok, samples: [{ anomalous: true, observedAt: '2026-12-01T12:01:00.000Z' }, { anomalous: false, observedAt: '2026-12-01T12:06:00.000Z' }], verifyBy, now }).state).toBe('recovered');
  });
  it('still anomalous or no evidence ⇒ pending, then failed after the verification window', () => {
    const bad = [{ anomalous: true, observedAt: '2026-12-01T12:07:00.000Z' }];
    expect(assessRecovery({ incidentStatus: 'open', rollback: ok, samples: bad, verifyBy, now }).state).toBe('pending');
    expect(assessRecovery({ incidentStatus: 'open', rollback: ok, samples: bad, verifyBy, now: new Date('2026-12-01T12:20:00.000Z') })).toMatchObject({ state: 'failed', reason: expect.stringMatching(/still anomalous/) });
    expect(assessRecovery({ incidentStatus: 'open', rollback: ok, samples: [], verifyBy, now: new Date('2026-12-01T12:20:00.000Z') })).toMatchObject({ state: 'failed', reason: expect.stringMatching(/no evidence/) });
  });
});

const policy = () => new PolicyService({ guard: new FakeGuardClient(), stateStore: new InMemoryPolicyStateStore(), decisionLog: new InMemoryDecisionLog(), settingsStore: new InMemoryPolicySettingsStore() });

describe('PDP: AutoRemediationPolicy', () => {
  it('allows the auto-remediation actor on an opted-in environment with every gate passed', async () => {
    const g = evaluateRemediationGates(facts()).gates;
    const r = await policy().evaluate(autoRollbackRequest('t1', incident(), env(), g, settings()));
    expect(r.verdict).toBe('allow');
    expect(r.decision.labels).toContain('remediation:auto_rollback');
  });
  it('denies another actor, a not-opted-in environment, failed gates and a confidence below the minimum', async () => {
    const g = evaluateRemediationGates(facts()).gates;
    const pdp = policy();
    const base = autoRollbackRequest('t1', incident(), env(), g, settings());
    expect((await pdp.evaluate({ ...base, principal: 'agent:developer', sessionId: 's1' })).verdict).toBe('deny');
    expect((await pdp.evaluate(autoRollbackRequest('t1', incident({ incidentId: 'inc_2' }), env(), g, settings({ enabled: false })))).verdict).toBe('deny');
    const bad = evaluateRemediationGates(facts({ hasRollbackPlan: false })).gates;
    const r = await pdp.evaluate(autoRollbackRequest('t1', incident({ incidentId: 'inc_3' }), env(), bad, settings()));
    expect(r).toMatchObject({ verdict: 'deny' });
    expect(r.decision.reason).toMatch(/rollback_plan/);
    expect((await pdp.evaluate(autoRollbackRequest('t1', incident({ incidentId: 'inc_4', rca: rca({ confidence: 0.6 }) }), env(), g, settings()))).verdict).toBe('deny');
  });
});

// ------------------------------------------------------------------ service flow
function world(opts: { pdpVerdict?: string; rollbackFails?: boolean; env?: Partial<GateEnv> } = {}) {
  const clock = new ManualClock(new Date(T0));
  const incidents = new InMemoryMonitoringStore();
  const store = new InMemoryRemediationStore();
  const events = new CollectingEventSink();
  const inbox: Array<{ tenantId: string; input: { requestedBy: string; title?: string; escalation: unknown } }> = [];
  const rollbacks: Array<{ incidentId: string; reason: string; by: Principal }> = [];
  const rb = new Map<string, { status: 'running' | 'succeeded' | 'failed'; finishedAt: string | null; error: string | null }>();
  const e = env(opts.env);
  const f: RemediationFacts = {
    environment: async (_t, id) => (id === e.environmentId ? e : null), environments: async () => [e], hasRollbackPlan: async () => true,
    rollbackOf: async (_t, dep) => rb.get(dep) ?? null, tenants: async () => ['t1'],
  };
  const pdp = policy();
  const svc = new AutoRemediationService({
    store, incidents, facts: f, events, clock,
    inbox: { escalate: async (tenantId, input) => { inbox.push({ tenantId, input }); return { itemId: `q_${inbox.length}` }; } },
    pdp: opts.pdpVerdict ? async () => ({ verdict: opts.pdpVerdict!, decision: { decisionId: 'pd_x', reason: 'tenant policy says no' } }) : (req) => pdp.evaluate(req),
    rollback: async (_t, by, incidentId, reason) => {
      if (opts.rollbackFails) throw new PlatformError('BAD_INPUT', 'no executable rollback plan', 'NO_ROLLBACK_PLAN');
      rollbacks.push({ incidentId, reason, by }); rb.set('dep_1', { status: 'running', finishedAt: null, error: null });
      return { workflowId: 'wf_rb', deploymentId: 'dep_1', releaseId: 'rel_1' };
    },
  });
  const seed = async (i: IncidentRecord = incident()) => { await incidents.runInTx('t1', (ctx) => incidents.insertIncident(ctx, i)); };
  const optIn = (over: Partial<RemediationSettings> = {}) => svc.updateSettings('t1', { id: 'lead', kind: 'human', roles: ['lead'] }, { environmentId: 'env_prod', enabled: true, minConfidence: 0.8, minSeverity: 'sev2', maxPerWindow: 1, windowMinutes: 60, verifyMinutes: 15, expectedRevision: 0, ...over });
  const signal = (at: string, anomalous: boolean, incidentId: string | null = 'inc_1') => incidents.runInTx('t1', (ctx) => incidents.insertSignal(ctx, {
    signalId: `sig_${at}`, tenantId: 't1', projectId: 'prj_1', environmentId: 'env_prod', releaseId: 'rel_1', deploymentId: 'dep_1', source: 'generic', kind: 'metric', name: 'api.errors', value: anomalous ? 0.3 : 0.01,
    threshold: 0.05, severity: null, message: '', labels: {}, classification: 'error_rate', fingerprint: 'f'.repeat(64), resolved: false, anomalous, incidentId, observedAt: at, createdAt: at,
  } satisfies SignalRecord));
  return { clock, incidents, store, events, inbox, rollbacks, rb, svc, seed, optIn, signal };
}

describe('AutoRemediationService', () => {
  it('default off: an environment without opt-in never rolls back', async () => {
    const w = world();
    await w.seed();
    expect(await w.svc.sweep('t1')).toEqual([]);
    expect(w.rollbacks).toHaveLength(0);
    expect((await w.svc.listSettings('t1'))[0]).toMatchObject({ environmentId: 'env_prod', enabled: false, revision: 0, environmentName: 'production' });
  });

  it('settings: optimistic revision, audit event', async () => {
    const w = world();
    expect(await w.optIn()).toMatchObject({ enabled: true, revision: 1, updatedBy: 'user:lead' });
    await expect(w.optIn()).rejects.toMatchObject({ code: 'BUSY' });
    expect(w.events.ofType('monitoring.auto_remediation_settings_updated')).toHaveLength(1);
    await expect(w.svc.updateSettings('t1', { id: 'x', kind: 'human', roles: [] }, { environmentId: 'env_nope', enabled: true, minConfidence: 0.8, minSeverity: 'sev2', maxPerWindow: 1, windowMinutes: 60, verifyMinutes: 15, expectedRevision: 0 }))
      .rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('opted in + high-confidence RCA: rolls back once via the PDP, audits, notifies, then verifies recovery', async () => {
    const w = world();
    await w.seed(); await w.optIn();
    await w.signal('2026-12-01T11:59:00.000Z', true);
    const out = await w.svc.sweep('t1');
    expect(out).toEqual([expect.objectContaining({ incidentId: 'inc_1', outcome: 'requested' })]);
    expect(w.rollbacks).toEqual([expect.objectContaining({ incidentId: 'inc_1', by: expect.objectContaining({ id: REMEDIATION_ACTOR, kind: 'service' }) })]);
    const req = w.events.ofType('incident.auto_remediation_requested');
    expect(req).toHaveLength(1);
    expect(req[0]!.payload).toMatchObject({ releaseId: 'rel_1', workflowId: 'wf_rb', confidence: 0.9, policyDecisionId: expect.any(String) });
    expect(w.inbox[0]!.input.escalation).toMatchObject({ diagnosis: { kind: 'auto_remediation', phase: 'requested' } });
    // second sweep: never a second rollback for the same incident; verification still pending (rollback running)
    expect(await w.svc.sweep('t1')).toEqual([expect.objectContaining({ outcome: 'pending' })]);
    expect(w.rollbacks).toHaveLength(1);
    // rollback finished, metrics back to normal ⇒ recovered
    w.clock.advance(5 * 60_000);
    w.rb.set('dep_1', { status: 'succeeded', finishedAt: '2026-12-01T12:04:00.000Z', error: null });
    await w.signal('2026-12-01T12:05:00.000Z', false, null);
    expect(await w.svc.sweep('t1')).toEqual([expect.objectContaining({ outcome: 'recovered' })]);
    expect((await w.svc.list('t1', {}))[0]).toMatchObject({ status: 'recovered', finishedAt: expect.any(String), inboxItemId: 'q_1' });
    expect(w.events.ofType('incident.auto_remediation_recovered')).toHaveLength(1);
    expect(w.incidents.incidentEvents.some((e) => e.kind === 'note' && /verified/.test(e.summary))).toBe(true);
  });

  it('no recovery within the verification window ⇒ escalated to humans (Inbox + event)', async () => {
    const w = world();
    await w.seed(); await w.optIn({ verifyMinutes: 10 });
    await w.signal('2026-12-01T11:59:00.000Z', true);
    await w.svc.sweep('t1');
    w.rb.set('dep_1', { status: 'succeeded', finishedAt: '2026-12-01T12:02:00.000Z', error: null });
    await w.signal('2026-12-01T12:03:00.000Z', true);
    w.clock.advance(5 * 60_000);
    expect(await w.svc.sweep('t1')).toEqual([expect.objectContaining({ outcome: 'pending' })]);
    w.clock.advance(6 * 60_000);
    expect(await w.svc.sweep('t1')).toEqual([expect.objectContaining({ outcome: 'escalated', reason: expect.stringMatching(/still anomalous/) })]);
    expect(w.inbox.at(-1)!.input.escalation).toMatchObject({ source: 'failure', diagnosis: { phase: 'not_recovered' } });
    expect(w.events.ofType('incident.auto_remediation_escalated')).toHaveLength(1);
    expect((await w.svc.list('t1', {}))[0]!.status).toBe('escalated');
    expect(await w.svc.sweep('t1')).toEqual([]); // terminal: never re-acted on
  });

  it('failed rollback ⇒ escalated immediately', async () => {
    const w = world();
    await w.seed(); await w.optIn();
    await w.svc.sweep('t1');
    w.rb.set('dep_1', { status: 'failed', finishedAt: T0, error: 'helm rollback failed' });
    expect(await w.svc.sweep('t1')).toEqual([expect.objectContaining({ outcome: 'escalated', reason: expect.stringMatching(/helm rollback failed/) })]);
  });

  it('freeze conflict ⇒ blocked once (recorded + escalated), never rolled back', async () => {
    const w = world({ env: { protection: { freezeWindows: [{ kind: 'once', start: '2026-12-01T00:00:00.000Z', end: '2026-12-02T00:00:00.000Z', reason: 'year-end' }] } } });
    await w.seed(); await w.optIn();
    expect(await w.svc.sweep('t1')).toEqual([expect.objectContaining({ outcome: 'blocked', reason: expect.stringMatching(/freeze/) })]);
    expect(w.rollbacks).toHaveLength(0);
    expect(w.inbox[0]!.input.escalation).toMatchObject({ source: 'policy', diagnosis: { phase: 'blocked' } });
    expect(w.events.ofType('incident.auto_remediation_blocked')).toHaveLength(1);
    expect(await w.svc.sweep('t1')).toEqual([]);
  });

  it('rate limit: a second incident in the window is blocked', async () => {
    const w = world();
    await w.seed(); await w.seed(incident({ incidentId: 'inc_2', fingerprint: 'e'.repeat(64) })); await w.optIn();
    const out = await w.svc.sweep('t1');
    expect(out.map((o) => o.outcome).sort()).toEqual(['blocked', 'requested']);
    expect(w.rollbacks).toHaveLength(1);
  });

  it('PDP verdict other than allow ⇒ blocked with the decision recorded', async () => {
    const w = world({ pdpVerdict: 'ask' });
    await w.seed(); await w.optIn();
    expect(await w.svc.sweep('t1')).toEqual([expect.objectContaining({ outcome: 'blocked', reason: expect.stringMatching(/policy ask/) })]);
    expect((await w.svc.list('t1', {}))[0]).toMatchObject({ status: 'blocked', policyVerdict: 'ask', policyDecisionId: 'pd_x' });
    expect(w.rollbacks).toHaveLength(0);
  });

  it('rollback request error ⇒ failed + escalation, never retried', async () => {
    const w = world({ rollbackFails: true });
    await w.seed(); await w.optIn();
    expect(await w.svc.sweep('t1')).toEqual([expect.objectContaining({ outcome: 'failed', reason: expect.stringMatching(/rollback plan/) })]);
    expect(w.inbox[0]!.input.escalation).toMatchObject({ diagnosis: { phase: 'request_failed' } });
    expect(w.events.ofType('incident.auto_remediation_failed')).toHaveLength(1);
    expect(await w.svc.sweep('t1')).toEqual([]);
  });

  it('low confidence / severity is left to humans silently (no record, no inbox)', async () => {
    const w = world();
    await w.seed(incident({ rca: rca({ confidence: 0.5 }) })); await w.optIn();
    expect(await w.svc.sweep('t1')).toEqual([]);
    expect(w.inbox).toHaveLength(0);
    expect(await w.svc.list('t1', {})).toEqual([]);
  });
});
