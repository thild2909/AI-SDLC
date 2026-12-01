import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeGuardClient } from '../src/clients/guard.client.js';
import type { Principal } from '../src/common/tx.js';
import { ManualClock } from '../src/common/util.js';
import { withSpan } from '../src/common/telemetry.js';
import { GENESIS_HASH } from '../src/events/chain.js';
import { appendEventTx } from '../src/events/event-store.js';
import { NatsJetStreamSink } from '../src/events/outbox.js';
import { CollectingEventSink } from '../src/events/sink.js';
import { EvidenceService } from '../src/evidence/evidence.service.js';
import { InboxService } from '../src/inbox/inbox.service.js';
import { InMemoryInboxStore } from '../src/inbox/stores.js';
import { LifecycleService } from '../src/lifecycle/lifecycle.service.js';
import { InMemoryDecisionLog } from '../src/policy/decision-log.js';
import { InMemoryPolicySettingsStore, PolicyService } from '../src/policy/policy.service.js';
import { InMemoryPolicyStateStore } from '../src/policy/state.js';
import { samplerFromEnv, startTracing, tracingConfigured, type TracingHandle } from '../src/tracing.js';

const ENV = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318', OTEL_SERVICE_NAME: 'msn-platform-test' };
const SECRET = 'TOP-SECRET-CONTENT-ghp_abcdef123456';
let handle: TracingHandle | undefined;
afterEach(async () => { await handle?.shutdown(); handle = undefined; });

function enable() {
  const exporter = new InMemorySpanExporter();
  handle = startTracing({ env: ENV, exporter, instrument: false, esmHooks: false });
  return exporter;
}
const named = (spans: ReadableSpan[], name: string) => spans.filter((s) => s.name === name);
/** Every attribute value + event of every span, serialised: the privacy check looks for content in here. */
const dump = (spans: ReadableSpan[]) => JSON.stringify(spans.map((s) => ({ a: s.attributes, e: s.events.map((e) => [e.name, e.attributes]), st: s.status })));

const policy = () => new PolicyService({ guard: new FakeGuardClient(), stateStore: new InMemoryPolicyStateStore(), decisionLog: new InMemoryDecisionLog(), settingsStore: new InMemoryPolicySettingsStore() });
const policyReq = { phase: 'TOOL_CALL', tenantId: 't1', principal: 'agent:dev', sessionId: 's', action: 'call', resource: 'src/secret.ts', capability: 'code.read', sideEffectClass: 'SE0' as const, autonomy: 'L2' as const, args: { path: SECRET, token: SECRET }, content: SECRET };

describe('tracing bootstrap', () => {
  it('is disabled (no-op, nothing installed) without OTEL_EXPORTER_OTLP_ENDPOINT', async () => {
    expect(tracingConfigured({})).toBe(false);
    expect(tracingConfigured({ OTEL_EXPORTER_OTLP_ENDPOINT: '  ' })).toBe(false);
    expect(tracingConfigured({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://c:4318/v1/traces' })).toBe(true);
    expect(tracingConfigured({ ...ENV, OTEL_SDK_DISABLED: 'true' })).toBe(false);
    const exporter = new InMemorySpanExporter();
    handle = startTracing({ env: {}, exporter, instrument: false, esmHooks: false });
    expect(handle.enabled).toBe(false);
    let recording = true;
    await withSpan('x', {}, async (s) => { recording = s.isRecording(); });
    await policy().evaluate(policyReq);
    expect(recording).toBe(false);
    expect(exporter.getFinishedSpans()).toHaveLength(0);
    expect(trace.getTracer('t').startSpan('y').isRecording()).toBe(false);
  });

  it('rejects an unsupported OTLP protocol / sampler before installing anything; honours OTEL_TRACES_SAMPLER', async () => {
    expect(() => startTracing({ env: { ...ENV, OTEL_EXPORTER_OTLP_PROTOCOL: 'carrier-pigeon' }, instrument: false, esmHooks: false })).toThrow(/not supported/);
    expect(() => startTracing({ env: { ...ENV, OTEL_TRACES_SAMPLER: 'sometimes' }, instrument: false, esmHooks: false })).toThrow(/not supported/);
    expect(trace.getTracer('t').startSpan('x').isRecording()).toBe(false);
    expect(samplerFromEnv({}).toString()).toMatch(/ParentBased.*AlwaysOn/);
    const exporter = new InMemorySpanExporter();
    handle = startTracing({ env: { ...ENV, OTEL_TRACES_SAMPLER: 'always_off' }, exporter, instrument: false, esmHooks: false });
    await withSpan('x', {}, async () => {});
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });

  it('enabled: resource service.name from env; shutdown uninstalls the provider', async () => {
    const exporter = enable();
    expect(handle!.enabled).toBe(true);
    await withSpan('probe', { 'msn.k': 'v', 'msn.drop': undefined }, async () => {});
    const [s] = exporter.getFinishedSpans();
    expect(s!.resource.attributes['service.name']).toBe('msn-platform-test');
    expect(s!.attributes).toEqual({ 'msn.k': 'v' });
    await handle!.shutdown();
    handle = undefined;
    expect(trace.getTracer('t').startSpan('after').isRecording()).toBe(false);
  });
});

describe('platform manual spans', () => {
  it('policy evaluation: phase, verdict, deciding policies — never args/content/resource', async () => {
    const exporter = enable();
    const ev = await policy().evaluate(policyReq);
    const [s] = named(exporter.getFinishedSpans(), 'platform.policy.evaluate');
    expect(s!.attributes).toMatchObject({
      'msn.policy.phase': 'TOOL_CALL', 'msn.policy.capability': 'code.read', 'msn.policy.verdict': ev.verdict,
      'msn.policy.deciding': ev.decision.decidingPolicies, 'msn.policy.decided_by': ev.decision.decidedBy, 'msn.policy.decision_id': ev.decision.decisionId,
    });
    expect(dump(exporter.getFinishedSpans())).not.toContain(SECRET);
    expect(dump(exporter.getFinishedSpans())).not.toContain('src/secret.ts');
  });

  it('a failing evaluation marks the span ERROR without the message text', async () => {
    const exporter = enable();
    await expect(policy().evaluate({ ...policyReq, phase: 'NOPE' })).rejects.toBeDefined();
    const [s] = named(exporter.getFinishedSpans(), 'platform.policy.evaluate');
    expect(s!.status.code).toBe(2);
    expect(s!.attributes['error.type']).toBe('BAD_INPUT');
    expect(dump([s!])).not.toContain('unknown policy phase');
  });

  it('gate evaluation: one span per gate with gate + passed, parent span with all_passed', async () => {
    const exporter = enable();
    const stored: unknown[] = [];
    const repo = {
      runInTx: (_t: string, fn: (ctx: unknown) => Promise<unknown>) => fn({}),
      listBindings: async () => [], getEvidenceMany: async () => [], latestVersions: async () => ({}), listUnknowns: async () => [], listApprovals: async () => [],
      insertGateResult: async (_c: unknown, r: unknown) => { stored.push(r); }, listGateResults: async () => stored,
    };
    const contexts = { forTask: async () => ({ taskId: 'task1', workItemId: 'wi1', projectId: 'p1', tier: 'T1' as const, acceptanceCriteria: [{ acId: 'AC-1', statement: SECRET, verificationMethods: ['unit_test'], minProofLevel: 'P1' }], blockingOpenQuestions: 0 }), forWorkItem: async () => { throw new Error('n/a'); } };
    const svc = new EvidenceService(repo as never, contexts as never, undefined, new CollectingEventSink(), new ManualClock());
    const r = await svc.evaluateGates('t1', { taskId: 'task1' }, { gates: ['G2', 'G3'] });
    const spans = exporter.getFinishedSpans();
    const gates = named(spans, 'platform.gate.evaluate');
    expect(gates.map((g) => g.attributes['msn.gate'])).toEqual(['G2', 'G3']);
    for (const g of gates) {
      const res = r.gates.find((x) => x.gate === g.attributes['msn.gate'])!;
      expect(g.attributes).toMatchObject({ 'msn.gate.status': res.status, 'msn.gate.passed': res.status === 'passed' });
    }
    const [parent] = named(spans, 'platform.gates.evaluate');
    expect(parent!.attributes).toMatchObject({ 'msn.task_id': 'task1', 'msn.gates.all_passed': r.allPassed, 'msn.gates': ['G2', 'G3'] });
    expect(gates.every((g) => g.parentSpanContext?.spanId === parent!.spanContext().spanId)).toBe(true);
    expect(dump(spans)).not.toContain(SECRET);
  });

  it('inbox decide: item, kind, decision, status — never the answer/rationale text', async () => {
    const exporter = enable();
    const inbox = new InboxService(new InMemoryInboxStore(), { clock: new ManualClock(), events: new CollectingEventSink() });
    const q = await inbox.askQuestion('t1', { requestedBy: 'o', workItemId: 'wi1', question: { question: 'Which?', options: [{ id: 'a', label: 'A' }], recommendedOptionId: 'a' } });
    const lc = new LifecycleService({ orchestrations: { get: async () => null }, inbox } as never);
    const ann: Principal = { id: 'ann', kind: 'human', roles: ['lead'] };
    await lc.decide('t1', q.itemId, ann, { decision: 'answer', optionId: 'a', answer: SECRET, rationale: SECRET });
    const [s] = named(exporter.getFinishedSpans(), 'platform.inbox.decide');
    expect(s!.attributes).toMatchObject({ 'msn.inbox.item_id': q.itemId, 'msn.inbox.kind': 'question', 'msn.inbox.decision': 'answer', 'msn.inbox.status': 'decided', 'msn.work_item_id': 'wi1' });
    expect(dump(exporter.getFinishedSpans())).not.toContain(SECRET);
  });

  it('event append: type, seq, duplicate — never the payload', async () => {
    const exporter = enable();
    const tx = { query: async (sql: string) => ({ rows: sql.includes('SELECT last_hash') ? [{ last_hash: GENESIS_HASH }] : sql.includes('RETURNING seq') ? [{ seq: '7' }] : [], rowCount: 1 }) };
    await appendEventTx(tx as never, { eventType: 'task.steer_requested', tenantId: 't1', actor: 'user:ann', payload: { message: SECRET } });
    const [s] = named(exporter.getFinishedSpans(), 'platform.event.append');
    expect(s!.attributes).toMatchObject({ 'msn.event.type': 'task.steer_requested', 'msn.tenant_id': 't1', 'msn.event.seq': 7, 'msn.event.duplicate': false });
    expect(dump(exporter.getFinishedSpans())).not.toContain(SECRET);
  });

  it('NATS publish: PRODUCER span and W3C traceparent injected into the message headers', async () => {
    const exporter = enable();
    const sink = new NatsJetStreamSink('nats://unused', 'MSN');
    const sent: { subject: string; headers: { get(k: string): string } }[] = [];
    (sink as unknown as { js: unknown }).js = { publish: async (subject: string, _d: Uint8Array, o: { headers: { get(k: string): string } }) => { sent.push({ subject, headers: o.headers }); } };
    await sink.publish({ outboxId: 1, eventId: 'ev1', tenantId: 't1', topic: 'msn.t1.task.steer_requested', payload: { eventType: 'task.steer_requested', payload: { message: SECRET } } } as never);
    const [s] = exporter.getFinishedSpans();
    expect(s!.name).toBe('msn.t1.task.steer_requested publish');
    expect(s!.kind).toBe(3); // PRODUCER
    expect(s!.attributes).toMatchObject({ 'messaging.system': 'nats', 'messaging.message.id': 'ev1', 'msn.event.type': 'task.steer_requested' });
    const tp = sent[0]!.headers.get('traceparent');
    expect(tp).toBe(`00-${s!.spanContext().traceId}-${s!.spanContext().spanId}-01`);
    expect(dump(exporter.getFinishedSpans())).not.toContain(SECRET);
  });
});
