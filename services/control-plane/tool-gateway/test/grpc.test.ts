import path from 'node:path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule, GrpcLifecycle } from '../src/app.module.js';
import { GUARD_PROTO, LOADER_OPTIONS, PLATFORM_PROTO, serviceCtor, TOOLS_PROTO, unary } from '../src/clients/proto.js';
import { fromStruct, toStruct } from '../src/clients/struct.js';
import { ToolGatewayGrpcServer } from '../src/grpc/server.js';
import { GrpcPolicyEnforcer } from '../src/clients/policy-client.js';
import { loadConfig } from '../src/config.js';
import { buildRuntime, type Runtime } from '../src/runtime.js';
import { json, mockFetch } from '../src/testing/fakes.js';
import { allowEgress, allowPolicy, scanner, silent, testConfig } from './helpers.js';

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

async function startServer(build: (s: grpc.Server) => void): Promise<{ server: grpc.Server; port: number }> {
  const server = new grpc.Server();
  build(server);
  const port = await new Promise<number>((res, rej) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (e, p) => (e ? rej(e) : res(p))));
  return { server, port };
}

const policyRequests: Any[] = [];
const policyAuth: string[] = [];
const guardScans: string[] = [];
const egressRequests: Any[] = [];

/** Fake msn.platform.v1.PolicyService: allow web.fetch, deny issue.get, ask for repo.read. */
function fakePolicy(s: grpc.Server) {
  const Svc = serviceCtor(PLATFORM_PROTO, 'msn.platform.v1.PolicyService');
  s.addService(Svc.service, {
    Evaluate: (call: grpc.ServerUnaryCall<Any, Any>, cb: grpc.sendUnaryData<Any>) => {
      policyRequests.push(call.request);
      policyAuth.push(String(call.metadata.get('authorization')[0] ?? ''));
      const cap = call.request['capability'];
      const verdict = cap === 'issue.get' ? 'deny' : cap === 'repo.read' ? 'ask' : 'allow';
      cb(null, { decision_id: `pd_${policyRequests.length}`, verdict, reason: `fake:${verdict}`, decided_by: 'DECIDED_BY_RULE', deciding_policies: ['fake'] });
    },
    ResolveAsk: (_c: unknown, cb: grpc.sendUnaryData<Any>) => cb({ code: grpc.status.UNIMPLEMENTED } as grpc.ServiceError, null),
  });
}

/** Fake msn.guard.v1.GuardService: redacts "sk-live-…" secrets; egress allows only hosts named in the rules. */
function fakeGuard(s: grpc.Server) {
  const Svc = serviceCtor(GUARD_PROTO, 'msn.guard.v1.GuardService');
  const unimpl = (_c: unknown, cb: grpc.sendUnaryData<Any>) => cb({ code: grpc.status.UNIMPLEMENTED } as grpc.ServiceError, null);
  s.addService(Svc.service, {
    ScanSecrets: (call: grpc.ServerUnaryCall<Any, Any>, cb: grpc.sendUnaryData<Any>) => {
      const text: string = call.request['text'];
      guardScans.push(text);
      const re = /sk-live-[A-Za-z0-9]+/g;
      const findings = [...text.matchAll(re)].map((m) => ({ kind: 'stripe_key', start: m.index, end: (m.index ?? 0) + m[0].length, preview: 'sk-live-…' }));
      cb(null, { findings, redacted: call.request['redact'] ? text.replace(re, '[REDACTED:stripe_key]') : '' });
    },
    CheckEgress: (call: grpc.ServerUnaryCall<Any, Any>, cb: grpc.sendUnaryData<Any>) => {
      egressRequests.push(call.request);
      const host = new URL(call.request['url']).host;
      const rule = (call.request['rules'] as string[]).find((r) => r.split(' ')[1]?.startsWith(host));
      cb(null, { allowed: !!rule, reason: rule ? 'matched' : 'no rule matches', matched_rule: rule ?? '' });
    },
    AnalyzeShell: unimpl, SubstituteCredentials: unimpl, ParseDiff: unimpl, AuditEntropy: unimpl,
  });
}

describe('gRPC round trip: ToolGateway server ⇄ fake PolicyService + GuardService on ephemeral ports', () => {
  let policySrv: { server: grpc.Server; port: number };
  let guardSrv: { server: grpc.Server; port: number };
  let rt: Runtime;
  let gw: ToolGatewayGrpcServer;
  let client: grpc.Client;

  beforeAll(async () => {
    policySrv = await startServer(fakePolicy);
    guardSrv = await startServer(fakeGuard);
    const m = mockFetch([
      { url: /^https:\/\/docs\.test\/guide$/, respond: () => new Response('<html><title>Guide</title><body>Use key sk-live-ABC123 to test. Steps follow.</body></html>', { headers: { 'content-type': 'text/html' } }) },
      { url: /evil\.test/, respond: () => json({}) },
    ]);
    rt = await buildRuntime(testConfig({
      MSN_POLICY_ADDR: `127.0.0.1:${policySrv.port}`, MSN_GUARD_ADDR: `127.0.0.1:${guardSrv.port}`, MSN_TOOL_EGRESS_RULES: 'GET docs.test/**',
    }), { fetch: m.fetch, logger: silent });
    gw = new ToolGatewayGrpcServer(rt.gateway, rt.metrics);
    const port = await gw.start('127.0.0.1', 0);
    const Ctor = serviceCtor(TOOLS_PROTO, 'msn.tools.v1.ToolGateway');
    client = new Ctor(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
  });
  afterAll(async () => {
    client?.close();
    await gw?.stop();
    await rt?.close();
    policySrv?.server.forceShutdown();
    guardSrv?.server.forceShutdown();
  });

  const scope = { tenant_id: 't1', project_id: 'p1', principal: 'agent:dev', role: 'AGENT_ROLE_DEVELOPER' };

  it('Catalog: core first with JSON-Schema Structs; other toolsets hidden', async () => {
    const r = await unary<Any, Any>(client, 'Catalog', { scope, task_id: 'task-1', enabled_toolsets: [] }, 5000);
    expect(r['tools'].map((t: Any) => t['toolset'])).toEqual(expect.arrayContaining(['core']));
    expect(new Set(r['tools'].map((t: Any) => t['toolset']))).toEqual(new Set(['core']));
    const web = r['tools'].find((t: Any) => t['capability'] === 'web.fetch');
    expect(web).toMatchObject({ tool_id: 'web.fetch', side_effect_class: 'SIDE_EFFECT_CLASS_SE0', risk_level: 'low', effects: ['network', 'carries_target_content'] });
    expect(fromStruct(web['input_schema'])).toMatchObject({ type: 'object', properties: { url: { type: 'string' } } });
    expect(r['hidden_toolsets']).toEqual(expect.arrayContaining(['scm_write', 'tracker', 'ci', 'browser']));
  });

  it('Catalog include_health: backend health evidence per tool (registry view); omitted by default', async () => {
    const plain = await unary<Any, Any>(client, 'Catalog', { scope, task_id: 'task-1', enabled_toolsets: [] }, 5000);
    expect(plain['tools'].every((t: Any) => (t['backend_health'] ?? []).length === 0)).toBe(true);
    const r = await unary<Any, Any>(client, 'Catalog', { scope, task_id: 'task-1', enabled_toolsets: [], include_health: true }, 5000);
    const web = r['tools'].find((t: Any) => t['capability'] === 'web.fetch');
    expect(web['backend_health'].length).toBeGreaterThan(0);
    const h = web['backend_health'][0];
    expect(h).toMatchObject({ backend: 'web_fetch', kind: 'connector' });
    expect(['healthy', 'unhealthy', 'stale', 'unknown']).toContain(h['status']);
  });

  it('Invoke (allow): egress checked via guard, output secret-redacted via guard ScanSecrets, untrusted + wrapped', async () => {
    const env = await unary<Any, Any>(client, 'Invoke', { scope, task_id: 'task-1', session_id: 's1', capability: 'web.fetch', args: toStruct({ url: 'https://docs.test/guide' }) }, 10_000);
    expect(env).toMatchObject({ ok: true, capability: 'web.fetch', tool_id: 'web.fetch', backend: 'web_fetch', trust: 'TRUST_LEVEL_UNTRUSTED', policy_decision_id: expect.stringMatching(/^pd_/) });
    const item = fromStruct(env['items'][0]);
    expect(item['title']).toBe('Guide');
    expect(String(item['text'])).toContain('[REDACTED:stripe_key]');
    expect(String(item['text'])).not.toContain('sk-live-ABC123');
    expect(env['wrapped']).toMatch(/^<<<MSN_UNTRUSTED_DATA nonce=/);
    expect(env['wrapped']).not.toContain('sk-live-ABC123');
    expect(env['attempts']).toEqual([{ backend: 'web_fetch', ok: true, code: 'ERROR_CODE_UNSPECIFIED', elapsed_ms: expect.any(Number), skipped: '' }]);
    expect(guardScans.some((t) => t.includes('sk-live-ABC123'))).toBe(true);
    expect(egressRequests.at(-1)).toMatchObject({ method: 'GET', url: 'https://docs.test/guide', rules: ['GET docs.test/**'] });
    const pr = policyRequests.at(-1)!;
    expect(pr).toMatchObject({ phase: 'TOOL_CALL', capability: 'web.fetch', action: 'invoke', resource: 'web.fetch', task_id: 'task-1', session_id: 's1', side_effect_class: 'SIDE_EFFECT_CLASS_SE0', effects: ['network', 'carries_target_content'] });
    expect(pr['scope']).toMatchObject({ tenant_id: 't1', role: 'AGENT_ROLE_DEVELOPER' });
    expect(fromStruct(pr['args'])).toEqual({ url: 'https://docs.test/guide' });
  });

  it('Invoke (deny / ask): POLICY_DENY and APPROVAL_REQUIRED with hints; no backend attempted', async () => {
    const deny = await unary<Any, Any>(client, 'Invoke', { scope, task_id: 'task-1', capability: 'issue.get', args: toStruct({ key: 'MSN-1' }) }, 5000);
    expect(deny).toMatchObject({ ok: false, error: { code: 'ERROR_CODE_POLICY_DENY', retryable: false }, attempts: [] });
    expect(deny['error']['hint']).toMatch(/Do NOT rephrase/);
    const ask = await unary<Any, Any>(client, 'Invoke', { scope, task_id: 'task-1', capability: 'repo.read', args: toStruct({ repo: 'a/b', path: 'x' }) }, 5000);
    expect(ask).toMatchObject({ ok: false, error: { code: 'ERROR_CODE_APPROVAL_REQUIRED' } });
    // presenting an unknown decision id does not bypass the ask
    const forged = await unary<Any, Any>(client, 'Invoke', { scope, task_id: 'task-1', capability: 'repo.read', args: toStruct({ repo: 'a/b', path: 'x' }), policy_decision_id: 'pd_forged' }, 5000);
    expect(forged['error']['code']).toBe('ERROR_CODE_APPROVAL_REQUIRED');
  });

  it('Invoke: egress to a non-allowlisted host is POLICY_DENY (guard CheckEgress, fail-closed)', async () => {
    const env = await unary<Any, Any>(client, 'Invoke', { scope, task_id: 'task-1', capability: 'web.fetch', args: toStruct({ url: 'https://evil.test/x' }) }, 5000);
    expect(env['error']['code']).toBe('ERROR_CODE_POLICY_DENY');
    expect(env['error']['message']).toMatch(/egress to evil\.test denied/);
  });

  it('Invoke with an idempotency key + Reconcile returns the recorded envelope', async () => {
    const req = { scope, task_id: 'task-1', capability: 'web.fetch', args: toStruct({ url: 'https://docs.test/guide' }), idempotency_key: 'idem-grpc-1', fencing_token: 3 };
    const first = await unary<Any, Any>(client, 'Invoke', req, 10_000);
    expect(first['ok']).toBe(true);
    const rec = await unary<Any, Any>(client, 'Reconcile', { scope, idempotency_key: 'idem-grpc-1' }, 5000);
    expect(rec).toMatchObject({ ok: true, invocation_id: first['invocation_id'], backend: 'web_fetch' });
    const stale = await unary<Any, Any>(client, 'Invoke', { ...req, fencing_token: 2 }, 5000);
    expect(stale['error']['code']).toBe('ERROR_CODE_STALE_FENCING_TOKEN');
    const none = await unary<Any, Any>(client, 'Reconcile', { scope, idempotency_key: 'nope' }, 5000);
    expect(none['error']['code']).toBe('ERROR_CODE_NOT_FOUND');
  });

  it('rejects requests without a tenant scope (INVALID_ARGUMENT)', async () => {
    await expect(unary(client, 'Invoke', { capability: 'web.fetch' }, 5000)).rejects.toMatchObject({ code: grpc.status.INVALID_ARGUMENT });
    await expect(unary(client, 'Reconcile', { scope }, 5000)).rejects.toMatchObject({ code: grpc.status.INVALID_ARGUMENT });
  });

  it('serves grpc.health.v1 and counts requests in /metrics', async () => {
    const def = protoLoader.loadSync(path.resolve(__dirname, '../proto/grpc/health/v1/health.proto'), LOADER_OPTIONS);
    const H = (grpc.loadPackageDefinition(def) as Any)['grpc']['health']['v1']['Health'] as grpc.ServiceClientConstructor;
    const h = new H(`127.0.0.1:${gw.boundPort}`, grpc.credentials.createInsecure());
    expect(await unary<Any, Any>(h, 'Check', { service: '' }, 5000)).toEqual({ status: 'SERVING' });
    expect(await unary<Any, Any>(h, 'Check', { service: 'msn.tools.v1.ToolGateway' }, 5000)).toEqual({ status: 'SERVING' });
    h.close();
    const text = rt.metrics.render();
    expect(text).toMatch(/msn_tool_invocations_total\{capability="web.fetch",code="",ok="true"\} \d+/);
    expect(text).toMatch(/msn_tool_grpc_requests_total\{method="Invoke",status="OK"\}/);
  });

  it('opt-in bearer token: calls without / with a wrong `authorization` are UNAUTHENTICATED; the right token passes', async () => {
    const secured = new ToolGatewayGrpcServer(rt.gateway, rt.metrics, { token: 's3cure-gw-token-0123456789' });
    const port = await secured.start('127.0.0.1', 0);
    const Ctor = serviceCtor(TOOLS_PROTO, 'msn.tools.v1.ToolGateway');
    const c = new Ctor(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
    const md = (v: string) => { const m = new grpc.Metadata(); m.set('authorization', v); return m; };
    try {
      const req = { scope, task_id: 'task-1', enabled_toolsets: [] };
      await expect(unary(c, 'Catalog', req, 5000)).rejects.toMatchObject({ code: grpc.status.UNAUTHENTICATED });
      await expect(unary(c, 'Catalog', req, 5000, md('Bearer wrong'))).rejects.toMatchObject({ code: grpc.status.UNAUTHENTICATED });
      const ok = await unary<Any, Any>(c, 'Catalog', req, 5000, md('Bearer s3cure-gw-token-0123456789'));
      expect(ok['tools'].length).toBeGreaterThan(0);
    } finally { c.close(); await secured.stop(); }
  });

  it('policy client sends MSN_GRPC_TOKEN as a bearer to the platform; staging/prod require a non-dev token', async () => {
    const p = new GrpcPolicyEnforcer(`127.0.0.1:${policySrv.port}`, 5000, undefined, 'platform-bearer-0123456789');
    try {
      await p.evaluate({ phase: 'TOOL_CALL', tool: rt.gateway.registry.get('web.fetch')!, args: { url: 'https://docs.test/x' }, ctx: { tenantId: 't1' } });
      expect(policyAuth.at(-1)).toBe('Bearer platform-bearer-0123456789');
    } finally { p.close(); }
    const base = { MSN_TOOL_STORE: 'memory', MSN_REDIS_ENABLED: 'false' };
    expect(() => loadConfig({ ...base, MSN_ENV: 'prod' })).toThrow(/MSN_GRPC_TOKEN/);
    expect(() => loadConfig({ ...base, MSN_ENV: 'staging', MSN_GRPC_TOKEN: 'msn_dev_token_0000' })).toThrow(/MSN_GRPC_TOKEN/);
    const gw = { MSN_TOOL_GATEWAY_GRPC_TOKEN: 'Gw7Rq2Lm9Xz4Kp8Vn3Ty' };
    expect(loadConfig({ ...base, ...gw, MSN_ENV: 'prod', MSN_GRPC_TOKEN: 'b7Qz1xR9kLmN4pVw2sYt8uHc' }).platformGrpcToken).toBe('b7Qz1xR9kLmN4pVw2sYt8uHc');
    expect(loadConfig({ ...base, MSN_TOOL_GATEWAY_GRPC_TOKEN: 'abc' }).grpcToken).toBe('abc'); // dev mode: any token, or none
    expect(loadConfig({ ...base }).grpcToken).toBeUndefined();
  });

  it('inbound gRPC bearer auth is mandatory outside local/dev/test (startup fails without a strong token)', () => {
    const base = { MSN_TOOL_STORE: 'memory', MSN_REDIS_ENABLED: 'false', MSN_GRPC_TOKEN: 'b7Qz1xR9kLmN4pVw2sYt8uHc' };
    for (const env of ['staging', 'prod']) {
      expect(() => loadConfig({ ...base, MSN_ENV: env })).toThrow(/MSN_TOOL_GATEWAY_GRPC_TOKEN/);
      expect(() => loadConfig({ ...base, MSN_ENV: env, MSN_TOOL_GATEWAY_GRPC_TOKEN: 'short' })).toThrow(/MSN_TOOL_GATEWAY_GRPC_TOKEN/);
      expect(() => loadConfig({ ...base, MSN_ENV: env, MSN_TOOL_GATEWAY_GRPC_TOKEN: 'msn-dev-gateway-token-000' })).toThrow(/MSN_TOOL_GATEWAY_GRPC_TOKEN/);
      expect(loadConfig({ ...base, MSN_ENV: env, MSN_TOOL_GATEWAY_GRPC_TOKEN: 'Gw7Rq2Lm9Xz4Kp8Vn3Ty' }).grpcToken).toBe('Gw7Rq2Lm9Xz4Kp8Vn3Ty');
    }
    for (const env of ['local', 'dev', 'test']) expect(() => loadConfig({ MSN_TOOL_STORE: 'memory', MSN_REDIS_ENABLED: 'false', MSN_ENV: env })).not.toThrow();
  });

  it('policy service unreachable ⇒ POLICY_DENY (TOOL_CALL is fail-closed)', async () => {
    const down = await buildRuntime(testConfig({ MSN_POLICY_ADDR: '127.0.0.1:1', MSN_GUARD_ADDR: `127.0.0.1:${guardSrv.port}`, MSN_POLICY_TIMEOUT_MS: '500' }), { logger: silent });
    try {
      const env = await down.gateway.invoke('web.fetch', { url: 'https://docs.test/guide' }, { tenantId: 't1', taskId: 'x' });
      expect(env.error!.code).toBe('POLICY_DENY');
      expect(env.error!.message).toMatch(/fail-closed/);
    } finally { await down.close(); }
  });
});

describe('NestJS application (Fastify HTTP + gRPC lifecycle)', () => {
  it('boots, serves /healthz /readyz /metrics /doctor and the gRPC endpoint, and shuts down cleanly', async () => {
    const app = await NestFactory.create<NestFastifyApplication>(
      AppModule.forRoot({ config: testConfig(), overrides: { policy: allowPolicy, scanner, egress: allowEgress, logger: silent } }),
      new FastifyAdapter(), { logger: false },
    );
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    const f = app.getHttpAdapter().getInstance();
    expect((await f.inject({ method: 'GET', url: '/healthz' })).json()).toEqual({ status: 'ok' });
    expect((await f.inject({ method: 'GET', url: '/readyz' })).json()).toMatchObject({ status: 'ready', db: true, backends: expect.arrayContaining(['web_fetch']) });
    const metrics = await f.inject({ method: 'GET', url: '/metrics' });
    expect(metrics.headers['content-type']).toMatch(/text\/plain/);
    expect(metrics.body).toContain('# TYPE msn_tool_invocations_total counter');
    const doctor = (await f.inject({ method: 'GET', url: '/doctor' })).json();
    expect(doctor.issues.some((i: Any) => i.message === 'backend is not registered')).toBe(true); // github/jira not configured
    const lifecycle = app.get(GrpcLifecycle);
    expect(lifecycle.server.isServing).toBe(true);
    const Ctor = serviceCtor(TOOLS_PROTO, 'msn.tools.v1.ToolGateway');
    const c = new Ctor(`127.0.0.1:${lifecycle.server.boundPort}`, grpc.credentials.createInsecure());
    const cat = await unary<Any, Any>(c, 'Catalog', { scope: { tenant_id: 't1' } }, 5000);
    expect(cat['tools'].length).toBeGreaterThan(0);
    c.close();
    await app.close();
    expect(lifecycle.server.isServing).toBe(false);
  });
});
