/** Deployment triage hook (src/deployments/triage.ts): request mapping, Inbox escalation, best-effort run, HTTP client, config. */
import { describe, expect, it } from 'vitest';
import {
  DeploymentTriage, FakeDeploymentTriageClient, HttpDeploymentTriageClient, buildTriageRequest, escalationFor, loadTriageConfig, type TriageFacts, type TriageReport,
} from '../src/deployments/triage.js';
import { Protection, type DeploymentRecord, type EnvironmentRecord, type ReleaseRecord } from '../src/deployments/types.js';

const env = (over: Partial<EnvironmentRecord> = {}): EnvironmentRecord => ({
  environmentId: 'env_p', tenantId: 't', projectId: 'p', name: 'prod-eu', kind: 'production', position: 2, description: '', protection: Protection.parse({}),
  driver: 'noop', targetConfig: {}, cost: {}, currentReleaseId: null, currentDeploymentId: null, healthStatus: 'unknown', healthDetail: {}, healthCheckedAt: null, revision: 1,
  createdBy: 'u', createdAt: '', updatedAt: '', archivedAt: null, ...over,
});
const release = { releaseId: 'rel_1', projectId: 'p', version: 'v1.4.0', title: 'R', status: 'failed' } as unknown as ReleaseRecord;
const plan = { strategy: 'redeploy_previous' as const, toReleaseId: 'rel_0', toVersion: 'v1.3.9', artifacts: [], steps: ['redeploy v1.3.9'] };
const deployment = (over: Partial<DeploymentRecord> = {}) => ({
  deploymentId: 'dep_1', releaseId: 'rel_1', environmentId: 'env_p', kind: 'deploy', status: 'rolled_back', rollbackPlan: plan,
  verification: { smoke: { passed: false, evidenceId: 'ev_1', method: 'production_smoke', summary: '1/2 smoke checks failed: [checkout (status 500)]' } }, ...over,
}) as unknown as DeploymentRecord;

const facts = (over: Partial<TriageFacts> = {}): TriageFacts => ({
  trigger: 'rollback_completed', reason: 'rolled back (automatic): verification failed: smoke: 1/2 smoke checks failed',
  release, deployment: deployment(), env: env(),
  items: [{ releaseId: 'rel_1', workItemId: 'WI-7', title: 'Checkout pricing', riskTier: 'T2', state: 'rolled_back', updatedAt: '' }, { releaseId: 'rel_1', workItemId: 'WI-8', title: 'Docs', riskTier: 'T0', state: 'rolled_back', updatedAt: '' }],
  changes: [{ changeSetId: 'cs_1', workItemId: 'WI-7', title: 'Refactor pricing', headCommit: 'abc1234', files: ['src/checkout/pricing.ts'] }],
  logs: [{ seq: 900001, at: '2026-12-02T10:00:00.000Z', stream: 'stderr', line: 'TypeError: cannot read discount' }],
  rollback: { status: 'succeeded', plan }, ...over,
});

const report = (over: Partial<TriageReport> = {}): TriageReport => ({
  reportId: 'TRI-1', trigger: 'rollback_completed', recommendedAction: 'fix_forward', actionRationale: 'fix CS', allowedActions: ['hold', 'fix_forward', 'escalate'],
  hypotheses: [{ id: 'H-1', title: 'Regression in pricing', category: 'code_change', confidence: 0.7, evidenceRefs: ['log:1', 'change:cs_1'], suspectedChangeRef: 'cs_1', suspectedWorkItemId: 'WI-7' }],
  suspectedChangeRef: 'cs_1', suspectedWorkItemId: 'WI-7', suspectedCommit: 'abc1234', decidedBy: 'model', summary: 'v1.4.0 on prod-eu: rolled back. Most likely: pricing.', notes: [],
  grounding: { claimsChecked: 3, claimsDropped: 1, hypothesesDropped: 0 }, ...over,
});

class FakeInbox {
  calls: Array<{ tenantId: string; input: { requestedBy: string; projectId?: string; title?: string; escalation: any } }> = [];
  fail: Error | null = null;
  async escalate(tenantId: string, input: { requestedBy: string; projectId?: string; title?: string; escalation: unknown }) {
    if (this.fail) throw this.fail;
    this.calls.push({ tenantId, input: input as any });
    return { itemId: `q_${this.calls.length}` };
  }
}

describe('buildTriageRequest', () => {
  it('maps verification, change sets (+ items without one), logs and the rollback state', () => {
    const r = buildTriageRequest(facts()) as any;
    expect(r).toMatchObject({ trigger: 'rollback_completed', releaseId: 'rel_1', deploymentId: 'dep_1', projectId: 'p', version: 'v1.4.0', environment: 'prod-eu', production: true });
    expect(r.verify).toEqual([{ kind: 'smoke', passed: false, summary: '1/2 smoke checks failed: [checkout (status 500)]', observations: { evidenceId: 'ev_1', method: 'production_smoke' } }]);
    expect(r.changes).toEqual([
      { ref: 'cs_1', workItemId: 'WI-7', title: 'Refactor pricing', riskTier: 'T2', headCommit: 'abc1234', files: ['src/checkout/pricing.ts'] },
      { ref: 'WI-8', workItemId: 'WI-8', title: 'Docs', riskTier: 'T0', files: [] },
    ]);
    expect(r.logs).toEqual([{ line: 'TypeError: cannot read discount', at: '2026-12-02T10:00:00.000Z', stream: 'stderr', source: 'deploy:dep_1' }]);
    expect(r.rollback).toEqual({ available: true, strategy: 'redeploy_previous', toVersion: 'v1.3.9', status: 'succeeded' });
    expect(r.healthy).toBeUndefined();
  });
  it('verify_failed without a rollback plan: missing kinds are not_run (never a pass), unhealthy target detected', () => {
    const r = buildTriageRequest(facts({
      trigger: 'verify_failed', reason: 'verification failed: smoke: target never became healthy within 60s', rollback: undefined,
      deployment: deployment({ rollbackPlan: { strategy: 'none', artifacts: [], steps: [] }, verification: {} }), env: env({ kind: 'staging', name: 'staging' }),
    })) as any;
    expect(r.production).toBe(false);
    expect(r.verify.map((v: any) => [v.kind, v.notRun])).toEqual([['smoke', true], ['canary', true], ['telemetry', true]]);
    expect(r.healthy).toBe(false);
    expect(r.rollback).toEqual({ available: false, strategy: 'none', toVersion: '', status: '' });
  });
});

describe('escalationFor', () => {
  it('options = allowed actions (+ investigate), recommendation, diagnosis carries the report; no work item / task (never signals a workflow)', () => {
    const e = escalationFor(facts(), report());
    expect(e.title).toBe('Triage v1.4.0 on prod-eu: fix forward');
    expect(e.escalation.options.map((o) => o.id)).toEqual(['hold', 'fix_forward', 'investigate']);
    expect(e.escalation.recommendedOptionId).toBe('fix_forward');
    expect(e.escalation).toMatchObject({ source: 'failure', origin: 'platform' });
    expect(e.escalation.diagnosis).toMatchObject({ kind: 'deployment_triage', sideEffects: 'none', reportId: 'TRI-1', suspectedChangeRef: 'cs_1', suspectedCommit: 'abc1234', topHypothesis: { title: 'Regression in pricing' } });
    expect(e.escalation).not.toHaveProperty('workItemId');
    expect(escalationFor(facts(), report({ recommendedAction: 'escalate' })).escalation.recommendedOptionId).toBe('investigate');
  });
});

describe('DeploymentTriage.run', () => {
  it('requests the report and stores it as an Inbox escalation', async () => {
    const client = new FakeDeploymentTriageClient(); client.report = report();
    const inbox = new FakeInbox();
    const out = await new DeploymentTriage({ client, inbox }).run('t1', facts());
    expect(out).toEqual({ report: expect.objectContaining({ reportId: 'TRI-1' }), inboxItemId: 'q_1' });
    expect(client.calls[0]!.tenantId).toBe('t1');
    expect(inbox.calls[0]).toMatchObject({ tenantId: 't1', input: { requestedBy: 'system:deployments', projectId: 'p' } });
  });
  it('is best effort: AI failure, malformed report or Inbox failure ⇒ null + warning, never throws', async () => {
    const warns: string[] = [];
    const logger = { warn: (m: string) => { warns.push(m); } };
    const client = new FakeDeploymentTriageClient(); client.fail = new Error('down');
    expect(await new DeploymentTriage({ client, inbox: new FakeInbox(), logger }).run('t1', facts())).toBeNull();
    const bad = new FakeDeploymentTriageClient(); bad.report = { hypotheses: undefined as any };
    expect(await new DeploymentTriage({ client: bad, inbox: new FakeInbox(), logger }).run('t1', facts())).toBeNull();
    const inbox = new FakeInbox(); inbox.fail = new Error('db');
    expect(await new DeploymentTriage({ client: new FakeDeploymentTriageClient(), inbox, logger }).run('t1', facts())).toBeNull();
    expect(warns).toHaveLength(3);
  });
  it('is off without a URL', async () => {
    const client = new FakeDeploymentTriageClient(null);
    const t = new DeploymentTriage({ client, inbox: new FakeInbox() });
    expect(t.enabled).toBe(false);
    expect(await t.run('t1', facts())).toBeNull();
    expect(client.calls).toHaveLength(0);
  });
});

describe('HttpDeploymentTriageClient', () => {
  it('POSTs /v1/ops/triage with the service token + tenant header and returns the report', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string, init: RequestInit) => { seen.push({ url, init }); return new Response(JSON.stringify(report()), { status: 200 }); }) as unknown as typeof fetch;
    const out = await new HttpDeploymentTriageClient('http://ai:8090/', 'svc', 1000, fetchImpl).triage('t1', { trigger: 'verify_failed' });
    expect(out.reportId).toBe('TRI-1');
    expect(seen[0]!.url).toBe('http://ai:8090/v1/ops/triage');
    expect(seen[0]!.init.headers).toMatchObject({ authorization: 'Bearer svc', 'x-msn-tenant': 't1' });
  });
  it('fails on non-2xx and when unconfigured', async () => {
    const fetchImpl = (async () => new Response('{"detail":"no"}', { status: 422 })) as unknown as typeof fetch;
    await expect(new HttpDeploymentTriageClient('http://ai', 'svc', 1000, fetchImpl).triage('t1', {})).rejects.toThrow('HTTP 422');
    await expect(new HttpDeploymentTriageClient('http://ai', undefined, 1000, fetchImpl).triage('t1', {})).rejects.toThrow('token');
    await expect(new HttpDeploymentTriageClient(null, 'svc', 1000, fetchImpl).triage('t1', {})).rejects.toThrow('not configured');
  });
});

describe('loadTriageConfig', () => {
  it('defaults to the local AI service in local/dev, off elsewhere; token falls back to MSN_SERVICE_TOKEN', () => {
    expect(loadTriageConfig('local', {})).toEqual({ url: 'http://localhost:8090', token: undefined, timeoutMs: 60_000, grpcAddr: null });
    expect(loadTriageConfig('prod', {}).url).toBeNull();
    expect(loadTriageConfig('prod', { MSN_OPS_TRIAGE_URL: 'http://ai:8090', MSN_SERVICE_TOKEN: 's', MSN_OPS_TRIAGE_TIMEOUT_MS: '5000' })).toEqual({ url: 'http://ai:8090', token: 's', timeoutMs: 5000, grpcAddr: null });
    expect(loadTriageConfig('dev', { MSN_OPS_TRIAGE_URL: '' }).url).toBeNull();
    expect(() => loadTriageConfig('dev', { MSN_OPS_TRIAGE_URL: 'not a url' })).toThrow('invalid triage configuration');
  });
});
