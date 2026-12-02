/** Monitoring (SDLC stage 8): payload parsing, anomaly detection, dedupe, RCA correlation, idempotent bug filing, health polling (in-memory store). */
import { describe, expect, it } from 'vitest';
import { PlatformError } from '../src/common/errors.js';
import type { Principal } from '../src/common/tx.js';
import { ManualClock } from '../src/common/util.js';
import { CollectingEventSink } from '../src/events/sink.js';
import type { DeployFacts, EnvFacts } from '../src/monitoring/facts.js';
import { mapSentryLevel, mapSeverityLabel, parseAlertmanager, parseGeneric, parseSentry } from '../src/monitoring/ingest.js';
import { MonitoringService, parseIngestToken, type BugFiler, type IngestScope } from '../src/monitoring/monitoring.service.js';
import { bugDescription, proposeRca, rankWorkItems, recommendAction, rollbackSuggested, type RcaChange, type RcaDeployment, type RcaInput, type RcaRelease } from '../src/monitoring/rca.js';
import { canTransitionIncident, classify, evaluate, fingerprint, healthFromWindow, percentile, probeWindow, stats, worstSeverity, zScore } from '../src/monitoring/rules.js';
import { InMemoryMonitoringStore } from '../src/monitoring/store.js';
import type { NormalizedSignal } from '../src/monitoring/types.js';

const NOW = '2026-12-01T12:00:00.000Z';
const D = { now: NOW };
const sig = (over: Partial<NormalizedSignal> = {}): NormalizedSignal => ({
  source: 'generic', kind: 'metric', name: 'api.errors', value: null, threshold: null, comparison: 'gt', severity: null, classification: null, message: '', labels: {},
  projectRef: 'prj_1', environmentRef: 'env_prod', releaseRef: null, resolved: false, observedAt: NOW, ...over,
});

// ------------------------------------------------------------------ parsing
describe('payload parsing', () => {
  const am = {
    version: '4', status: 'firing', commonLabels: { environment: 'production', project: 'prj_1' },
    alerts: [
      { status: 'firing', labels: { alertname: 'HighErrorRate', severity: 'critical', service: 'api' }, annotations: { summary: 'API 5xx above 10%', value: '0.12' }, startsAt: '2026-12-01T11:58:00Z', endsAt: '0001-01-01T00:00:00Z', fingerprint: 'abc123', generatorURL: 'http://prom/graph' },
      { status: 'resolved', labels: { alertname: 'DiskFull', severity: 'warning', env: 'staging' }, annotations: { description: 'disk ok' }, startsAt: '2026-12-01T10:00:00Z', endsAt: '2026-12-01T11:00:00Z' },
    ],
  };
  it('Alertmanager: one signal per alert, labels → project / environment / severity, resolved alerts flagged with endsAt', () => {
    const [a, b] = parseAlertmanager(am, D);
    expect(a).toMatchObject({ source: 'alertmanager', kind: 'alert', name: 'HighErrorRate', severity: 'sev1', environmentRef: 'production', projectRef: 'prj_1', value: 0.12, resolved: false, observedAt: '2026-12-01T11:58:00.000Z', message: 'API 5xx above 10%' });
    expect(a!.labels).toMatchObject({ service: 'api', alertmanager_fingerprint: 'abc123', generator_url: 'http://prom/graph' });
    // common label `environment` wins over nothing; the alert's own `env` label is lower priority than `environment`
    expect(b).toMatchObject({ name: 'DiskFull', severity: 'sev3', resolved: true, observedAt: '2026-12-01T11:00:00.000Z', environmentRef: 'production' });
    expect(() => parseAlertmanager({ foo: 1 }, D)).toThrow(PlatformError);
  });
  it('Sentry: issue / event_alert / metric_alert / legacy plugin payloads', () => {
    const issue = parseSentry({ action: 'created', data: { issue: { id: '42', shortId: 'API-1A', title: 'TypeError: x is undefined', culprit: 'checkout/cart.ts', level: 'error', lastSeen: '2026-12-01T11:59:00Z', project: { slug: 'shop' } } } }, { ...D, environment: 'production' }, 'issue');
    expect(issue[0]).toMatchObject({ source: 'sentry', kind: 'log', name: 'sentry.issue.42', severity: 'sev3', classification: 'error_rate', environmentRef: 'production', resolved: false });
    expect(issue[0]!.message).toBe('TypeError: x is undefined (checkout/cart.ts)');
    expect(parseSentry({ action: 'resolved', data: { issue: { id: '42', title: 't', level: 'error' } } }, D)[0]!.resolved).toBe(true);
    const ev = parseSentry({ action: 'triggered', data: { event: { event_id: 'e1', issue_id: '7', title: 'Fatal crash', level: 'fatal', environment: 'production', release: '1.4.0', tags: [['route', '/checkout']], datetime: '2026-12-01T11:00:00Z' }, triggered_rule: 'r' } }, D, 'event_alert');
    expect(ev[0]).toMatchObject({ name: 'sentry.issue.7', severity: 'sev2', environmentRef: 'production', releaseRef: '1.4.0', observedAt: '2026-12-01T11:00:00.000Z' });
    expect(ev[0]!.labels.route).toBe('/checkout');
    const metric = parseSentry({ action: 'critical', data: { metric_alert: { alert_rule: { name: 'p95 latency', environment: 'production' } }, description_text: 'p95 > 2s' } }, D, 'metric_alert');
    expect(metric[0]).toMatchObject({ kind: 'alert', name: 'sentry.metric.p95 latency', severity: 'sev2', message: 'p95 > 2s', classification: null });
    const legacy = parseSentry({ id: '9', project_slug: 'shop', culprit: 'db.query', level: 'error', message: 'Deadlock detected', event: { environment: 'production', tags: { release: '2.0.0' } } }, D);
    expect(legacy[0]).toMatchObject({ name: 'sentry.issue.9', environmentRef: 'production', releaseRef: '2.0.0' });
    expect(() => parseSentry({ nothing: true }, D)).toThrow(/unsupported Sentry/);
  });
  it('generic: single, array and {signals} batches; validation errors are BAD_INPUT', () => {
    const one = parseGeneric({ project: 'prj_1', environment: 'production', kind: 'metric', name: 'p95', value: 2500, threshold: 2000, labels: { route: '/a' } }, D);
    expect(one[0]).toMatchObject({ source: 'generic', value: 2500, threshold: 2000, comparison: 'gt', projectRef: 'prj_1', environmentRef: 'production', message: 'p95', observedAt: NOW });
    expect(parseGeneric([{ environment: 'e', kind: 'log', name: 'x' }, { environment: 'e', kind: 'alert', name: 'y', severity: 'sev2' }], D)).toHaveLength(2);
    expect(parseGeneric({ signals: [{ environment: 'e', kind: 'log', name: 'x', observedAt: '2026-12-01T10:00:00+02:00' }] }, D)[0]!.observedAt).toBe('2026-12-01T08:00:00.000Z');
    expect(() => parseGeneric({ environment: 'e', kind: 'trace', name: 'x' }, D)).toThrow(/invalid signal/);
  });
  it('severity mappings', () => {
    expect([mapSeverityLabel('critical'), mapSeverityLabel('ERROR'), mapSeverityLabel('warning'), mapSeverityLabel('info'), mapSeverityLabel('sev2'), mapSeverityLabel('weird')]).toEqual(['sev1', 'sev2', 'sev3', 'sev4', 'sev2', null]);
    expect([mapSentryLevel('fatal'), mapSentryLevel('error'), mapSentryLevel('warning')]).toEqual(['sev2', 'sev3', 'sev4']);
  });
});

// ------------------------------------------------------------------ detection rules
describe('anomaly detection rules', () => {
  it('classifies by explicit value, label, keywords, then kind', () => {
    expect(classify(sig({ classification: 'data' }))).toBe('data');
    expect(classify(sig({ labels: { classification: 'security' } }))).toBe('security');
    expect(classify(sig({ name: 'http.latency_p95' }))).toBe('latency');
    expect(classify(sig({ name: 'InstanceDown' }))).toBe('availability');
    expect(classify(sig({ name: 'node_cpu_usage' }))).toBe('saturation');
    expect(classify(sig({ name: 'HighErrorRate' }))).toBe('error_rate');
    expect(classify(sig({ name: 'LoginBruteForce', message: 'auth failures spiking' }))).toBe('security');
    expect(classify(sig({ name: 'thing', kind: 'log' }))).toBe('error_rate');
    expect(classify(sig({ name: 'thing', kind: 'alert' }))).toBe('availability');
  });
  it('fingerprint is stable per project + environment + name (case-insensitive) and differs otherwise', () => {
    expect(fingerprint('p', 'e', 'HighErrorRate')).toBe(fingerprint('p', 'e', 'higherrorrate'));
    expect(fingerprint('p', 'e', 'a')).not.toBe(fingerprint('p', 'e2', 'a'));
    expect(fingerprint('p', null, 'a')).toMatch(/^[0-9a-f]{64}$/);
  });
  it('statistics: mean / sample stddev / z-score / nearest-rank percentile', () => {
    expect(stats([2, 4, 4, 4, 5, 5, 7, 9])).toMatchObject({ n: 8, mean: 5 });
    expect(stats([2, 4, 4, 4, 5, 5, 7, 9]).stddev).toBeCloseTo(2.138, 3);
    expect(zScore([1, 1, 1, 1], 5)).toBeNull(); // too short (min 5)
    expect(zScore([1, 1, 1, 1, 1], 5)).toBeNull(); // flat
    expect(zScore([10, 12, 11, 9, 10, 11], 30)!).toBeGreaterThan(10);
    expect(percentile([5, 1, 3, 2, 4], 95)).toBe(5);
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([], 95)).toBeNull();
  });
  it('threshold breach (gt / lt), z-score anomaly, recovery, alerts, logs, resolved', () => {
    const env = { history: [], environmentKind: 'production' };
    expect(evaluate(sig({ value: 0.2, threshold: 0.05 }), 'error_rate', env)).toMatchObject({ anomalous: true, severity: 'sev2' }); // 4× threshold
    expect(evaluate(sig({ value: 0.07, threshold: 0.05 }), 'error_rate', env)).toMatchObject({ anomalous: true, severity: 'sev3' });
    expect(evaluate(sig({ value: 0.01, threshold: 0.05 }), 'error_rate', env)).toMatchObject({ anomalous: false, recovered: true });
    expect(evaluate(sig({ value: 0.9, threshold: 0.99, comparison: 'lt' }), 'availability', env)).toMatchObject({ anomalous: true, severity: 'sev1' });
    const hist = [100, 110, 95, 105, 100, 98, 102];
    const z = evaluate(sig({ name: 'p95', value: 400 }), 'latency', { history: hist, environmentKind: 'production' });
    expect(z.anomalous).toBe(true); expect(z.z!).toBeGreaterThan(3); expect(z.severity).toBe('sev2'); // |z| ≥ 6
    expect(evaluate(sig({ name: 'p95', value: 104 }), 'latency', { history: hist, environmentKind: 'production' }).anomalous).toBe(false);
    // `lt` metrics are only anomalous downwards
    expect(evaluate(sig({ value: 400, comparison: 'lt' }), 'latency', { history: hist, environmentKind: 'production' }).anomalous).toBe(false);
    expect(evaluate(sig({ kind: 'alert', name: 'X' }), 'availability', env)).toMatchObject({ anomalous: true, severity: 'sev1' });
    expect(evaluate(sig({ kind: 'log', severity: 'sev3' }), 'error_rate', env)).toMatchObject({ anomalous: true, severity: 'sev3' });
    expect(evaluate(sig({ kind: 'log', severity: 'sev4' }), 'error_rate', env).anomalous).toBe(false);
    expect(evaluate(sig({ kind: 'alert', resolved: true }), 'availability', env).anomalous).toBe(false);
  });
  it('severity: declared wins; non-production environments are demoted', () => {
    expect(evaluate(sig({ kind: 'alert', severity: 'sev3' }), 'availability', { history: [], environmentKind: 'production' }).severity).toBe('sev3');
    expect(evaluate(sig({ kind: 'alert' }), 'availability', { history: [], environmentKind: 'staging' }).severity).toBe('sev2');
    expect(evaluate(sig({ kind: 'alert' }), 'availability', { history: [], environmentKind: 'development' }).severity).toBe('sev3');
    expect(evaluate(sig({ kind: 'alert' }), 'security', { history: [], environmentKind: 'development' }).severity).toBe('sev4');
    expect(worstSeverity('sev3', 'sev1')).toBe('sev1');
  });
  it('probe window and environment health', () => {
    const w = probeWindow([{ ok: true, latencyMs: 100 }, { ok: true, latencyMs: 300 }, { ok: false, latencyMs: 5000 }, { ok: true, latencyMs: 200 }]);
    expect(w).toEqual({ n: 4, errorRate: 0.25, p95LatencyMs: 300 });
    expect(healthFromWindow(w, true)).toBe('degraded');
    expect(healthFromWindow({ n: 3, errorRate: 0, p95LatencyMs: 120 }, true)).toBe('healthy');
    expect(healthFromWindow({ n: 3, errorRate: 1, p95LatencyMs: null }, false)).toBe('down');
    expect(healthFromWindow({ n: 0, errorRate: 0, p95LatencyMs: null }, false)).toBe('unknown');
  });
  it('incident state machine', () => {
    expect(canTransitionIncident('open', 'acknowledged')).toBe(true);
    expect(canTransitionIncident('mitigated', 'open')).toBe(true);
    expect(canTransitionIncident('resolved', 'open')).toBe(false);
    expect(canTransitionIncident('acknowledged', 'open')).toBe(false);
  });
});

// ------------------------------------------------------------------ RCA
const dep = (over: Partial<RcaDeployment> = {}): RcaDeployment => ({ deploymentId: 'dep_2', releaseId: 'rel_2', version: '1.2.0', kind: 'deploy', status: 'succeeded', createdAt: '2026-12-01T11:20:00.000Z', startedAt: '2026-12-01T11:20:00.000Z', finishedAt: '2026-12-01T11:30:00.000Z', hasRollbackPlan: true, ...over });
const rel2: RcaRelease = { releaseId: 'rel_2', version: '1.2.0', title: 'Checkout revamp', status: 'released', items: [
  { workItemId: 'wi_a', title: 'Add coupon field', riskTier: 'T1' }, { workItemId: 'wi_b', title: 'Rewrite checkout cart', riskTier: 'T2' }, { workItemId: 'wi_c', title: 'Docs', riskTier: 'T0' },
] };
const rcaInput = (over: Partial<RcaInput> = {}): RcaInput => ({
  incident: { firstSeenAt: '2026-12-01T11:50:00.000Z', severity: 'sev1', classification: 'error_rate', title: 'errors' },
  environment: { environmentId: 'env_prod', name: 'production', kind: 'production', currentReleaseId: 'rel_2', currentDeploymentId: 'dep_2' },
  deployments: [dep(), dep({ deploymentId: 'dep_1', releaseId: 'rel_1', version: '1.1.0', finishedAt: '2026-12-01T02:00:00.000Z', startedAt: null, createdAt: '2026-12-01T01:50:00.000Z' })],
  releases: { rel_2: rel2 }, changes: [], signals: [{ name: 'HighErrorRate', message: 'POST /checkout 500', labels: { route: '/checkout/cart' }, observedAt: '2026-12-01T11:50:00.000Z', releaseId: null }],
  windowHours: 24, now: NOW, ...over,
});

describe('RCA correlation', () => {
  it('suspects the most recent deployment before the first signal; current + recent + sev1 ⇒ rollback', () => {
    const r = proposeRca(rcaInput());
    expect(r.suspectedReleaseId).toBe('rel_2');
    expect(r.suspectedDeploymentId).toBe('dep_2');
    expect(r.confidence).toBe(0.75); // 0.35 + 0.3 (≤1h) + 0.1 current + 0.05 class − 0.05 (several candidates)
    expect(r.recommendedAction).toBe('rollback');
    expect(r.suspectedWorkItemIds[0]).toBe('wi_b'); // "checkout" + "cart" shared with the signal
    expect(r.evidence.map((e) => e.kind)).toEqual(expect.arrayContaining(['deployment', 'release', 'work_item', 'signal']));
    expect(r.suspectedCause).toMatch(/1\.2\.0 was deployed to production 20 min before the first signal/);
    expect(rollbackSuggested('sev1', r, { currentReleaseId: 'rel_2' })).toBe(true);
    expect(rollbackSuggested('sev2', r, { currentReleaseId: 'rel_2' })).toBe(false);
    expect(rollbackSuggested('sev1', r, { currentReleaseId: 'rel_9' })).toBe(false);
  });
  it('no deployment in the window ⇒ investigate with low confidence', () => {
    const r = proposeRca(rcaInput({ deployments: [dep({ finishedAt: '2026-11-25T00:00:00.000Z' })] }));
    expect(r).toMatchObject({ suspectedReleaseId: null, recommendedAction: 'investigate', confidence: 0.2, suspectedWorkItemIds: [] });
    expect(r.suspectedCause).toMatch(/No deployment/);
  });
  it('a release named by the signals beats plain recency; deployments after the first signal (beyond slack) are ignored', () => {
    const r = proposeRca(rcaInput({ signals: [{ name: 'x', message: '', labels: { release: '1.1.0' }, observedAt: NOW, releaseId: 'rel_1' }], releases: {} }));
    expect(r.suspectedReleaseId).toBe('rel_1');
    const later = proposeRca(rcaInput({ deployments: [dep({ finishedAt: '2026-12-01T12:30:00.000Z' })] }));
    expect(later.suspectedReleaseId).toBeNull();
  });
  it('not current / no rollback plan ⇒ hotfix; already rolled back lowers confidence', () => {
    const notCurrent = proposeRca(rcaInput({ environment: { environmentId: 'env_prod', name: 'production', kind: 'production', currentReleaseId: 'rel_3', currentDeploymentId: 'dep_3' } }));
    expect(notCurrent.recommendedAction).toBe('hotfix');
    const rolled = proposeRca(rcaInput({ deployments: [dep({ status: 'rolled_back' })] }));
    expect(rolled.confidence).toBeLessThan(0.75);
    expect(recommendAction({ suspected: true, isCurrent: true, hasRollbackPlan: false, confidence: 0.9, severity: 'sev1' })).toBe('hotfix');
    expect(recommendAction({ suspected: true, isCurrent: true, hasRollbackPlan: true, confidence: 0.9, severity: 'sev3' })).toBe('hotfix');
    expect(recommendAction({ suspected: true, isCurrent: false, hasRollbackPlan: true, confidence: 0.3, severity: 'sev1' })).toBe('investigate');
  });
  it('ranks work items by overlap with changed files, then tier', () => {
    const changes: RcaChange[] = [{ workItemId: 'wi_c', changeSetId: 'cs_1', title: 'docs', headCommit: 'abcdef1234567890', url: null, files: ['src/payments/gateway.ts'] }];
    const ranked = rankWorkItems(rel2.items, changes, [{ name: 'PaymentGatewayTimeout', message: 'payments gateway timeout', labels: {}, observedAt: NOW, releaseId: null }]);
    expect(ranked[0]!.workItemId).toBe('wi_c');
    expect(ranked.slice(1).map((x) => x.workItemId)).toEqual(['wi_b', 'wi_a']); // tier order when no overlap
    const r = proposeRca(rcaInput({ changes, signals: [{ name: 'PaymentGatewayTimeout', message: 'payments gateway', labels: {}, observedAt: NOW, releaseId: null }] }));
    expect(r.evidence.find((e) => e.kind === 'change')?.summary).toMatch(/abcdef123456: src\/payments\/gateway\.ts/);
  });
});

// ------------------------------------------------------------------ service (in-memory)
class FakeFacts implements DeployFacts {
  envs: EnvFacts[] = [
    { environmentId: 'env_prod', projectId: 'prj_1', name: 'production', kind: 'production', currentReleaseId: 'rel_2', currentDeploymentId: 'dep_2', healthUrl: 'http://app.test/health', healthStatus: 'unknown', healthCheckedAt: null, archived: false },
    { environmentId: 'env_stg', projectId: 'prj_1', name: 'staging', kind: 'staging', currentReleaseId: null, currentDeploymentId: null, healthUrl: null, healthStatus: 'unknown', healthCheckedAt: null, archived: false },
  ];
  deployments: RcaDeployment[] = [dep()];
  health: Array<{ environmentId: string; status: string; detail: Record<string, unknown> }> = [];
  async projectExists(_t: string, id: string) { return id === 'prj_1'; }
  async environments(_t: string, projectId?: string) { return this.envs.filter((e) => !projectId || e.projectId === projectId); }
  async environment(_t: string, id: string) { return this.envs.find((e) => e.environmentId === id) ?? null; }
  async releaseByRef(_t: string, _p: string, ref: string) { return ref === '1.2.0' || ref === 'rel_2' ? { releaseId: 'rel_2', version: '1.2.0' } : null; }
  async release(_t: string, id: string) { return id === 'rel_2' ? rel2 : null; }
  async deploymentsTo(_t: string, envId: string, since: string) { return envId === 'env_prod' ? this.deployments.filter((d) => (d.finishedAt ?? d.createdAt) >= since) : []; }
  async changes() { return []; }
  async setHealth(_t: string, environmentId: string, status: string, detail: Record<string, unknown>) { this.health.push({ environmentId, status, detail }); }
  async healthTenants() { return ['t1']; }
}

function setup(over: { fileBug?: BugFiler } = {}) {
  const store = new InMemoryMonitoringStore();
  const facts = new FakeFacts();
  const events = new CollectingEventSink();
  const clock = new ManualClock(new Date(NOW));
  const bugs: Array<{ workItemId: string; title: string; description?: string; kind: string }> = [];
  const filed = new Set<string>();
  const rollbacks: unknown[] = [];
  const fileBug: BugFiler = over.fileBug ?? (async (_t, _by, input) => { bugs.push({ workItemId: input.workItemId, title: input.title, kind: input.kind, ...(input.description ? { description: input.description } : {}) }); filed.add(input.workItemId); return { workItemId: input.workItemId }; });
  let fetchImpl: typeof fetch = async () => new Response('ok', { status: 200 });
  const svc = new MonitoringService({
    store, facts, events, clock, fileBug, workItemExists: async (_t, id) => filed.has(id),
    rollback: async (_t, _by, input) => { rollbacks.push(input); return { workflowId: 'wf_rb', deploymentId: 'dep_2' }; },
    fetch: ((...a: Parameters<typeof fetch>) => fetchImpl(...a)) as typeof fetch,
  });
  return { svc, store, facts, events, clock, bugs, rollbacks, setFetch: (f: typeof fetch) => { fetchImpl = f; } };
}
const scope: IngestScope = { tenantId: 't1', projectId: 'prj_1', environmentId: null, actor: 'ingest:mit_x' };
const human: Principal = { id: 'ann', kind: 'human', roles: ['admin'] };
const amFiring = (name = 'HighErrorRate', severity = 'critical', status = 'firing') => ({ alerts: [{ status, labels: { alertname: name, severity, environment: 'production' }, annotations: { summary: `${name} on api` }, startsAt: '2026-12-01T11:50:00Z', endsAt: status === 'resolved' ? '2026-12-01T11:55:00Z' : '0001-01-01T00:00:00Z' }] });

describe('MonitoringService', () => {
  it('opens a sev1 incident with RCA, rollback suggestion and an automatic bug work item; emits events', async () => {
    const { svc, store, events, bugs } = setup();
    const r = await svc.ingest(scope, 'alertmanager', amFiring());
    expect(r.results[0]).toMatchObject({ action: 'opened', anomalous: true, severity: 'sev1' });
    const inc = await svc.getIncident('t1', r.results[0]!.incidentId!);
    expect(inc).toMatchObject({ status: 'open', severity: 'sev1', classification: 'error_rate', environmentId: 'env_prod', releaseId: 'rel_2', deploymentId: 'dep_2', rollbackSuggested: true, suspectedReleaseIsCurrent: true });
    expect(inc.rca).toMatchObject({ suspectedReleaseId: 'rel_2', recommendedAction: 'rollback' });
    expect(inc.bugWorkItemId).toBe(bugs[0]!.workItemId);
    expect(bugs[0]).toMatchObject({ kind: 'incident', title: expect.stringMatching(/^\[sev1\] error rate: HighErrorRate on api \(production\)/) });
    expect(bugs[0]!.description).toMatch(/Suspected release: rel_2/);
    expect(inc.events.map((e) => e.kind)).toEqual(['opened', 'rca_proposed', 'bug_created']);
    expect(inc.signals).toHaveLength(1);
    expect(events.ofType('incident.opened')).toHaveLength(1);
    expect(events.ofType('incident.bug_created')).toHaveLength(1);
    expect(events.ofType('incident.updated').some((e) => (e.payload as { change?: string }).change === 'rca')).toBe(true);
    expect(store.signals[0]!.incidentId).toBe(inc.incidentId);
  });

  it('dedupes repeat signals by fingerprint; resolved at the source ⇒ mitigated; firing again ⇒ reopened', async () => {
    const { svc, store, bugs } = setup();
    const a = await svc.ingest(scope, 'alertmanager', amFiring('Slow', 'warning'));
    const b = await svc.ingest(scope, 'alertmanager', amFiring('Slow', 'warning'));
    expect(b.results[0]).toMatchObject({ action: 'updated', incidentId: a.results[0]!.incidentId });
    expect(store.incidents.size).toBe(1);
    expect([...store.incidents.values()][0]).toMatchObject({ signalCount: 2, severity: 'sev3' });
    expect(bugs).toHaveLength(0); // sev3: on demand only
    // escalation to sev1 files the bug
    const c = await svc.ingest(scope, 'alertmanager', amFiring('Slow', 'critical'));
    expect(c.results[0]!.action).toBe('updated');
    expect([...store.incidents.values()][0]!.severity).toBe('sev1');
    expect(bugs).toHaveLength(1);
    const m = await svc.ingest(scope, 'alertmanager', amFiring('Slow', 'critical', 'resolved'));
    expect(m.results[0]!.action).toBe('mitigated');
    expect([...store.incidents.values()][0]!.status).toBe('mitigated');
    const again = await svc.ingest(scope, 'alertmanager', amFiring('Slow', 'critical'));
    expect(again.results[0]!.action).toBe('updated');
    const cur = [...store.incidents.values()][0]!;
    expect(cur.status).toBe('open');
    const tl = await svc.getIncident('t1', cur.incidentId);
    expect(tl.events.map((e) => e.kind)).toEqual(expect.arrayContaining(['severity_changed', 'status_changed']));
  });

  it('recurrence after resolve opens a NEW incident; human transitions follow the state machine', async () => {
    const { svc, store, events } = setup();
    const a = await svc.ingest(scope, 'alertmanager', amFiring('X', 'warning'));
    const id = a.results[0]!.incidentId!;
    expect((await svc.transition('t1', human, id, 'acknowledged')).acknowledgedBy).toBe('user:ann');
    const res = await svc.transition('t1', human, id, 'resolved', 'fixed config');
    expect(res).toMatchObject({ status: 'resolved', resolution: 'fixed config', resolvedBy: 'user:ann', rollbackSuggested: false });
    expect(events.ofType('incident.resolved')).toHaveLength(1);
    await expect(svc.transition('t1', human, id, 'acknowledged')).rejects.toThrow(/cannot move/);
    const b = await svc.ingest(scope, 'alertmanager', amFiring('X', 'warning'));
    expect(b.results[0]!.action).toBe('opened');
    expect(b.results[0]!.incidentId).not.toBe(id);
    expect(store.incidents.size).toBe(2);
  });

  it('bug filing is idempotent per incident (sequential and concurrent) and a failed intake releases the claim', async () => {
    const { svc, bugs } = setup();
    const id = (await svc.ingest(scope, 'alertmanager', amFiring('Y', 'warning'))).results[0]!.incidentId!;
    const [x, y] = await Promise.all([svc.createBug('t1', human, id), svc.createBug('t1', human, id)]);
    expect(bugs).toHaveLength(1);
    expect([x.created, y.created].sort()).toEqual([false, true]);
    expect(x.workItemId).toBe(y.workItemId);
    const z = await svc.createBug('t1', human, id);
    expect(z).toMatchObject({ created: false, workItemId: x.workItemId });
    expect(bugs).toHaveLength(1);

    let fail = true;
    const filedIds: string[] = [];
    const s2 = setup({ fileBug: async (_t, _b, input) => { if (fail) throw new PlatformError('UPSTREAM_TRANSIENT', 'db down'); filedIds.push(input.workItemId); return { workItemId: input.workItemId }; } });
    const id2 = (await s2.svc.ingest(scope, 'alertmanager', amFiring('Z', 'warning'))).results[0]!.incidentId!;
    await expect(s2.svc.createBug('t1', human, id2)).rejects.toThrow(/db down/);
    expect((await s2.svc.getIncident('t1', id2)).bugWorkItemId).toBeNull();
    expect((await s2.svc.getIncident('t1', id2)).events.some((e) => e.kind === 'bug_failed')).toBe(true);
    fail = false;
    const ok = await s2.svc.createBug('t1', human, id2);
    expect(ok.created).toBe(true);
    expect(filedIds).toEqual([ok.workItemId]);
  });

  it('automatic bug filing failure never fails ingestion', async () => {
    const s = setup({ fileBug: async () => { throw new Error('orchestrator down'); } });
    const r = await s.svc.ingest(scope, 'alertmanager', amFiring());
    expect(r.results[0]!.action).toBe('opened');
    expect((await s.svc.getIncident('t1', r.results[0]!.incidentId!)).bugWorkItemId).toBeNull();
  });

  it('metrics: z-score against rolling history, recovery mitigates', async () => {
    const { svc, store, clock } = setup();
    const gs = (value: number, at: string) => ({ environment: 'production', kind: 'metric', name: 'checkout.p95_ms', value, threshold: 5000, observedAt: at });
    for (let i = 0; i < 6; i++) { clock.advance(60_000); const r = await svc.ingest(scope, 'generic', gs(200 + (i % 3) * 10, `2026-12-01T11:0${i}:00Z`)); expect(r.results[0]!.anomalous).toBe(false); }
    const spike = await svc.ingest(scope, 'generic', gs(900, '2026-12-01T11:07:00Z'));
    expect(spike.results[0]).toMatchObject({ action: 'opened', anomalous: true });
    expect(spike.results[0]!.reasons.join()).toMatch(/σ above/);
    const back = await svc.ingest(scope, 'generic', gs(205, '2026-12-01T11:08:00Z'));
    expect(back.results[0]!.action).toBe('mitigated');
    expect(store.incidents.get(spike.results[0]!.incidentId!)!.status).toBe('mitigated');
  });

  it('binding: project ingest token pins the project; unknown environments / projects are rejected', async () => {
    const { svc } = setup();
    await expect(svc.ingest({ ...scope, projectId: null }, 'generic', { environment: 'nowhere', kind: 'log', name: 'x' })).rejects.toThrow(/no project/);
    await expect(svc.ingest({ ...scope, projectId: null }, 'generic', { project: 'prj_404', environment: 'nowhere', kind: 'log', name: 'x' })).rejects.toThrow(/not found/);
    const ok = await svc.ingest({ ...scope, projectId: null }, 'generic', { environment: 'env_stg', kind: 'log', name: 'x', release: '1.2.0' });
    expect(ok.results[0]!.severity).toBe('sev4'); // log: sev3 by default, staging demotes one level
    await expect(svc.ingest({ ...scope, environmentId: 'env_gone' }, 'generic', { environment: 'production', kind: 'log', name: 'x' })).rejects.toThrow(/no longer exists/);
  });

  it('rollback action calls the deployments rollback entry point for the suspected release (never automatically)', async () => {
    const { svc, rollbacks, events } = setup();
    const id = (await svc.ingest(scope, 'alertmanager', amFiring())).results[0]!.incidentId!;
    expect(rollbacks).toHaveLength(0);
    const r = await svc.rollback('t1', human, id, 'error spike after 1.2.0');
    expect(r).toMatchObject({ releaseId: 'rel_2', workflowId: 'wf_rb' });
    expect(rollbacks[0]).toMatchObject({ id: 'rel_2', environmentId: 'env_prod', reason: expect.stringContaining(id) });
    expect(events.ofType('incident.updated').some((e) => (e.payload as { change?: string }).change === 'rollback_requested')).toBe(true);
  });

  it('health polling records probe / error-rate / latency signals, writes environment health and opens an availability incident when down', async () => {
    const { svc, store, facts, clock, setFetch, bugs } = setup();
    for (let i = 0; i < 3; i++) { clock.advance(60_000); expect(await svc.pollHealth('t1')).toEqual([{ environmentId: 'env_prod', status: 'healthy' }]); }
    expect(store.signals.filter((s) => s.name === 'health.probe')).toHaveLength(3);
    expect(store.signals.some((s) => s.name === 'http.error_rate')).toBe(true);
    expect(facts.health.at(-1)).toMatchObject({ environmentId: 'env_prod', status: 'healthy', detail: { source: 'monitoring_probe', httpStatus: 200 } });
    setFetch(async () => { throw new Error('ECONNREFUSED'); });
    let last;
    for (let i = 0; i < 10; i++) { clock.advance(60_000); last = await svc.pollHealth('t1'); }
    expect(last).toEqual([{ environmentId: 'env_prod', status: 'down' }]);
    const incs = [...store.incidents.values()];
    expect(incs).toHaveLength(1);
    expect(incs[0]).toMatchObject({ classification: 'availability', severity: 'sev1', source: 'health_probe' });
    expect(bugs).toHaveLength(1);
    setFetch(async () => new Response('ok', { status: 200 }));
    for (let i = 0; i < 10; i++) { clock.advance(60_000); await svc.pollHealth('t1'); }
    expect(store.incidents.get(incs[0]!.incidentId)!.status).toBe('mitigated');
    expect(await svc.pollAllTenants()).toEqual({ tenants: 1, failed: [] });
  });

  it('ingest tokens: minted once, verified by hash, tenant + project pinned, revocable', async () => {
    const { svc } = setup();
    const t = await svc.createIngestToken('t1', human, { projectId: 'prj_1', environmentId: 'env_prod', name: 'alertmanager' });
    expect(t.token).toMatch(/^msnmon\./);
    expect(parseIngestToken(t.token)).toMatchObject({ tenantId: 't1', tokenId: t.tokenId });
    expect(await svc.authenticateIngest(t.token)).toMatchObject({ tenantId: 't1', projectId: 'prj_1', environmentId: 'env_prod' });
    expect(await svc.authenticateIngest('msnpat.xyz')).toBeNull();
    const forged = t.token.slice(0, -4) + (t.token.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    await expect(svc.authenticateIngest(forged)).rejects.toThrow(/invalid ingest token/);
    expect((await svc.listIngestTokens('t1')).items[0]).not.toHaveProperty('tokenHash');
    await svc.revokeIngestToken('t1', t.tokenId);
    await expect(svc.authenticateIngest(t.token)).rejects.toThrow(/revoked/);
    await expect(svc.createIngestToken('t1', human, { projectId: 'prj_1', environmentId: 'env_other', name: 'x' })).rejects.toThrow(/not an environment/);
  });

  it('list + summary dashboard', async () => {
    const { svc } = setup();
    await svc.ingest(scope, 'alertmanager', amFiring('A', 'critical'));
    const b = await svc.ingest(scope, 'alertmanager', amFiring('B', 'warning'));
    await svc.transition('t1', human, b.results[0]!.incidentId!, 'resolved', 'ok');
    const active = await svc.listIncidents('t1', { active: true });
    expect(active.items.map((i) => i.environmentName)).toEqual(['production']);
    expect((await svc.listIncidents('t1', { severity: 'sev3' })).items).toHaveLength(1);
    const s = await svc.summary('t1', 'prj_1');
    expect(s).toMatchObject({ active: 1, bySeverity: { sev1: 1 }, byStatus: { open: 1, resolved: 1 }, resolvedLast30d: 1, bugsFiled: 1, rollbackSuggested: 1 });
    expect(s.environments.find((e) => e.environmentId === 'env_prod')).toMatchObject({ monitored: true, activeIncidents: 1 });
  });

  it('bug description carries summary, RCA, evidence and the console link', () => {
    const text = bugDescription({
      incidentId: 'inc_1', tenantId: 't', projectId: 'p', environmentId: 'e', releaseId: null, deploymentId: null, fingerprint: 'f', title: 'latency: slow', status: 'open', severity: 'sev2', classification: 'latency',
      source: 'generic', signalCount: 3, firstSeenAt: NOW, lastSeenAt: NOW, acknowledgedAt: null, acknowledgedBy: null, mitigatedAt: null, resolvedAt: null, resolvedBy: null, resolution: null,
      rca: proposeRca(rcaInput()), rollbackSuggested: false, bugWorkItemId: null, revision: 1, createdAt: NOW, updatedAt: NOW,
    }, { environmentName: 'production', releaseVersion: '1.2.0', consolePath: '/monitoring/inc_1' });
    expect(text).toMatch(/Incident inc_1 \(sev2, latency\)/);
    expect(text).toMatch(/Suspected cause: Release 1\.2\.0/);
    expect(text).toMatch(/\[deployment dep_2\]/);
    expect(text).toMatch(/Incident: \/monitoring\/inc_1/);
  });
});
