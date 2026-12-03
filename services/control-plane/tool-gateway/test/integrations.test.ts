/**
 * Registry-backed connector config (platform admin module): envelope compatibility with the platform, per-tenant
 * routing of jira / github backends with env fallback, SSRF guard, and IntegrationAdmin test-connection probes.
 */
import * as grpc from '@grpc/grpc-js';
import { afterEach, describe, expect, it } from 'vitest';
import { loadProto } from '../src/clients/proto.js';
import { ToolGatewayGrpcServer } from '../src/grpc/server.js';
import { IntegrationAdminService, INTEGRATIONS_PROTO } from '../src/integrations/admin-service.js';
import { assertPublicHost, isPrivateAddress, mcpAuthHeaders } from '../src/integrations/connectors.js';
import { HttpClient } from '../src/connectors/http.js';
import { InMemoryIntegrationRegistry, loadKeyring, openEnvelope, type Envelope, type RegistryEntry } from '../src/integrations/registry.js';
import type { Runtime } from '../src/runtime.js';
import { json, mockFetch } from '../src/testing/fakes.js';
import { keys, runtime } from './helpers.js';

/** Produced by the platform's seal() (src/admin/crypto.ts) for tenant `tg-fixture-tenant` with KEK = 32 × 0x0b. */
const FIXTURE: Envelope = JSON.parse('{"v":1,"alg":"A256GCM+A256GCMKW","kid":"fixture-kek","wrappedDek":"AwanPaK_6Bez3By3WjBTv_Lp0ueap-UNMZfwUouECjs","dekIv":"I2dfWk6NObgx29XD","dekTag":"UXLY4mODzK3bzNJbzDRHfQ","iv":"vVCMNTQyExezCNAI","tag":"Aw-hzJJaD4TdPEwlXbSZcg","ct":"0wX0mdAoVsnCofyJlpyTgWBoPh3oIvba"}');
const KEK = Buffer.alloc(32, 11).toString('base64');

const entry = (tenantId: string, over: Partial<RegistryEntry>): RegistryEntry => ({ integrationId: `int_${tenantId}`, tenantId, kind: 'jira', name: 'Jira', enabled: true, version: 1, config: {}, ...over });

let rt: Runtime | undefined;
afterEach(async () => { await rt?.close(); rt = undefined; });

describe('envelope compatibility with the platform vault', () => {
  it('decrypts a platform-sealed secret with the shared KEK; wrong tenant / purpose / key fail', () => {
    const ring = loadKeyring({ MSN_ENV: 'prod', MSN_ADMIN_KEK: KEK, MSN_ADMIN_KEK_ID: 'fixture-kek' });
    const purpose = 'integration:jira#sec_01fixturefixturefixturefixtu';
    expect(openEnvelope(ring, 'tg-fixture-tenant', purpose, FIXTURE)).toBe('jira-token-from-platform');
    expect(() => openEnvelope(ring, 'other-tenant', purpose, FIXTURE)).toThrow();
    expect(() => openEnvelope(ring, 'tg-fixture-tenant', 'integration:jira#sec_other', FIXTURE)).toThrow();
    expect(() => openEnvelope(loadKeyring({ MSN_ENV: 'test' }), 'tg-fixture-tenant', purpose, FIXTURE)).toThrow(/no key-encryption key/);
    expect(() => loadKeyring({ MSN_ENV: 'prod' })).toThrow(/required/);
  });
});

describe('per-tenant connector routing (registry first, env fallback)', () => {
  const ctx = (tenantId: string) => ({ tenantId, taskId: 'task-1' });
  const issue = () => json({ id: '1', key: 'MSN-1', fields: { summary: 'S', status: { name: 'To Do' } } });

  it('uses the tenant registry entry (its base URL + decrypted token), env config for others, refuses when neither', async () => {
    const m = mockFetch([{ method: 'GET', url: /\/rest\/api\/3\/issue\/MSN-1/, respond: issue }]);
    const registry = new InMemoryIntegrationRegistry([
      entry('acme', { config: { baseUrl: 'https://acme.atlassian.test', email: 'bot@acme.test', authKind: 'basic' }, secret: 'acme-token-123' }),
      entry('globex', { enabled: false, config: { baseUrl: 'https://globex.atlassian.test', authKind: 'bearer' }, secret: 'globex-token' }),
    ]);
    rt = await runtime({ MSN_JIRA_BASE_URL: 'https://env.atlassian.test', MSN_JIRA_EMAIL: 'env@x.test', MSN_JIRA_API_TOKEN: 'env-token-123' }, { fetch: m.fetch, integrationRegistry: registry });
    expect((await rt.gateway.invoke('issue.get', { key: 'MSN-1' }, ctx('acme'))).ok).toBe(true);
    expect(m.calls[0]!.url).toMatch(/^https:\/\/acme\.atlassian\.test\//);
    expect(m.calls[0]!.headers.get('authorization')).toBe(`Basic ${Buffer.from('bot@acme.test:acme-token-123').toString('base64')}`);
    // disabled registry entry → env fallback
    expect((await rt.gateway.invoke('issue.get', { key: 'MSN-1' }, ctx('globex'))).ok).toBe(true);
    expect(m.calls[1]!.url).toMatch(/^https:\/\/env\.atlassian\.test\//);
    expect(rt.integrationAdmin).toBeDefined();
  });

  it('without env config and without a registry entry the call is refused (PERMISSION_DENIED, no fallback)', async () => {
    const m = mockFetch([{ url: /./, respond: issue }]);
    rt = await runtime({}, { fetch: m.fetch, integrationRegistry: new InMemoryIntegrationRegistry([]) });
    const r = await rt.gateway.invoke('issue.get', { key: 'MSN-1' }, ctx('nobody'));
    expect(r.error).toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(m.calls).toHaveLength(0);
  });

  it('github_actions routes through the linked GitHub App of the tenant', async () => {
    const m = mockFetch([
      { method: 'POST', url: /\/app\/installations\/77\/access_tokens$/, respond: () => json({ token: 'ghs_inst', expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201) },
      { method: 'GET', url: /\/repos\/acme\/shop\/actions\/runs\/5$/, respond: () => json({ id: 5, status: 'completed', conclusion: 'success', html_url: 'https://gh/run/5', head_sha: 'abc', name: 'ci' }) },
    ]);
    const app = entry('acme', { integrationId: 'int_app', kind: 'github_app', config: { appId: '42', installationId: 77, apiBaseUrl: 'https://api.github.test' }, secret: keys.privatePem });
    const ci = entry('acme', { integrationId: 'int_ci', kind: 'github_actions', config: { githubAppIntegrationId: 'int_app', repository: 'acme/shop' } });
    rt = await runtime({}, { fetch: m.fetch, integrationRegistry: new InMemoryIntegrationRegistry([app, ci]) });
    const r = await rt.gateway.invoke('ci.run_status', { repo: 'acme/shop', run_id: 5 }, ctx('acme'));
    expect(r.error).toBeUndefined();
    expect(r.backend).toBe('github_actions');
    expect(m.calls.some((c) => /access_tokens/.test(c.url))).toBe(true);
  });
});

describe('SSRF guard for tenant-configured hosts', () => {
  it('private / loopback / link-local addresses are refused outside local/dev/test; https required', async () => {
    expect(['10.0.0.1', '127.0.0.1', '169.254.169.254', '192.168.1.1', '172.20.0.1', '::1', 'fd00::1'].every(isPrivateAddress)).toBe(true);
    expect(isPrivateAddress('140.82.112.3')).toBe(false);
    await expect(assertPublicHost('https://metadata.internal', false, async () => ['169.254.169.254'])).rejects.toMatchObject({ code: 'POLICY_DENY' });
    await expect(assertPublicHost('http://jira.example.com', false, async () => ['1.2.3.4'])).rejects.toMatchObject({ code: 'POLICY_DENY' });
    await expect(assertPublicHost('https://jira.example.com', false, async () => ['1.2.3.4'])).resolves.toBeUndefined();
    await expect(assertPublicHost('http://127.0.0.1:8080', true)).resolves.toBeUndefined();
  });
});

describe('IntegrationAdmin.TestConnection probes (existing connectors, no secret in outcomes)', () => {
  const svc = (rows: RegistryEntry[], routes: Parameters<typeof mockFetch>[0]) => {
    const m = mockFetch(routes);
    return { m, s: new IntegrationAdminService({ registry: new InMemoryIntegrationRegistry(rows), http: new HttpClient({ fetch: m.fetch }), allowPrivateHosts: true }) };
  };

  it('jira: GET /myself; 401 ⇒ unhealthy with a classified code', async () => {
    const ok = svc([entry('t', { config: { baseUrl: 'https://j.test', email: 'b@x.test', authKind: 'basic' }, secret: 'tok-secret-1' })], [{ method: 'GET', url: /\/rest\/api\/3\/myself$/, respond: () => json({ accountId: 'a1', displayName: 'Bot' }) }]);
    expect(await ok.s.testConnection('t', 'int_t')).toMatchObject({ ok: true, probe: 'GET /rest/api/3/myself', itemCount: 1, detail: 'authenticated as Bot' });
    const bad = svc([entry('t', { config: { baseUrl: 'https://j.test', email: 'b@x.test', authKind: 'basic' }, secret: 'tok-secret-1' })], [{ url: /./, respond: () => json({ errorMessages: ['tok-secret-1 is invalid'] }, 401) }]);
    const r = await bad.s.testConnection('t', 'int_t');
    expect(r.ok).toBe(false);
    expect(r.code).toBeDefined();
    expect(r.detail).not.toContain('tok-secret-1');
  });

  it('a stored secret that could not be decrypted fails the test with that reason, before any upstream call', async () => {
    const { s, m } = svc([entry('t', { kind: 'mcp_server', config: { serverName: 'figma', url: 'https://mcp.figma.test/mcp' }, secretError: 'stored secret could not be decrypted (no key-encryption key kek-1)' })], [{ url: /./, respond: () => json({}, 401) }]);
    const r = await s.testConnection('t', 'int_t');
    expect(r).toMatchObject({ ok: false, code: 'PERMISSION_DENIED', detail: expect.stringContaining('could not be decrypted') });
    expect(m.calls).toHaveLength(0);
  });

  it('github_app: GET /app with the App JWT (+ installation token when an installation is set)', async () => {
    const { s, m } = svc([entry('t', { kind: 'github_app', config: { appId: '42', installationId: 9, apiBaseUrl: 'https://api.github.test' }, secret: keys.privatePem })], [
      { method: 'GET', url: /\/app$/, respond: () => json({ id: 42, slug: 'msn-bot' }) },
      { method: 'POST', url: /\/app\/installations\/9\/access_tokens$/, respond: () => json({ token: 'ghs_x', expires_at: new Date(Date.now() + 3600_000).toISOString() }, 201) },
    ]);
    const r = await s.testConnection('t', 'int_t');
    expect(r).toMatchObject({ ok: true, detail: expect.stringMatching(/msn-bot.*installation 9/) });
    expect(m.calls[0]!.headers.get('authorization')).toMatch(/^Bearer ey/);
  });

  it('gitlab: GET /api/v4/user with PRIVATE-TOKEN', async () => {
    const { s, m } = svc([entry('t', { kind: 'gitlab', config: { baseUrl: 'https://gl.test' }, secret: 'glpat-secret' })], [{ method: 'GET', url: /\/api\/v4\/user$/, respond: () => json({ id: 7, username: 'bot' }) }]);
    expect(await s.testConnection('t', 'int_t')).toMatchObject({ ok: true, detail: 'authenticated as @bot' });
    expect(m.calls[0]!.headers.get('private-token')).toBe('glpat-secret');
  });

  it('slack: empty payload → 400 no_text means live (nothing posted); 404 means dead; URL never echoed', async () => {
    const url = 'https://hooks.slack.com/services/T1/B1/SECRETpart';
    const live = svc([entry('t', { kind: 'slack_webhook', config: {}, secret: url })], [{ method: 'POST', url: /hooks\.slack\.com/, respond: () => new Response('no_text', { status: 400 }) }]);
    expect(await live.s.testConnection('t', 'int_t')).toMatchObject({ ok: true });
    expect(JSON.parse(live.m.calls[0]!.body!)).toEqual({});
    const dead = svc([entry('t', { kind: 'slack_webhook', config: {}, secret: url })], [{ method: 'POST', url: /hooks\.slack\.com/, respond: () => new Response(`no_service ${url}`, { status: 404 }) }]);
    const r = await dead.s.testConnection('t', 'int_t');
    expect(r).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' });
    expect(r.detail).not.toContain('SECRETpart');
  });

  it('unknown integration ⇒ NOT_FOUND; other tenants’ entries are invisible', async () => {
    const { s } = svc([entry('a', {})], []);
    await expect(s.testConnection('b', 'int_a')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('is served over gRPC (msn.tools.v1.IntegrationAdmin) next to ToolGateway', async () => {
    rt = await runtime({}, { integrationRegistry: new InMemoryIntegrationRegistry([entry('t', { kind: 'gitlab', config: { baseUrl: 'https://gl.test' } })]) });
    const server = new ToolGatewayGrpcServer(rt.gateway, rt.metrics, { integrationAdmin: rt.integrationAdmin });
    const port = await server.start('127.0.0.1', 0);
    const pkg = loadProto(INTEGRATIONS_PROTO) as unknown as { msn: { tools: { v1: { IntegrationAdmin: grpc.ServiceClientConstructor } } } };
    const c = new pkg.msn.tools.v1.IntegrationAdmin(`127.0.0.1:${port}`, grpc.credentials.createInsecure());
    try {
      const res = await new Promise<Record<string, unknown>>((resolve, reject) => (c as unknown as Record<string, Function>).TestConnection!({ scope: { tenant_id: 't' }, integration_id: 'int_t' }, (e: Error | null, r: Record<string, unknown>) => (e ? reject(e) : resolve(r))));
      expect(res).toMatchObject({ ok: false, code: 'ERROR_CODE_PERMISSION_DENIED' }); // no token configured
      const inv = await new Promise<Record<string, unknown>>((resolve, reject) => (c as unknown as Record<string, Function>).InvalidateRegistry!({ scope: { tenant_id: 't' } }, (e: Error | null, r: Record<string, unknown>) => (e ? reject(e) : resolve(r))));
      expect(inv).toHaveProperty('dropped');
    } finally { c.close(); await server.stop(); }
  });
});

describe('mcpAuthHeaders', () => {
  it('sends secrets as Bearer by default, Figma PATs as X-Figma-Token, and honours config.authHeader', () => {
    expect(mcpAuthHeaders(undefined)).toBeUndefined();
    expect(mcpAuthHeaders('abc')).toEqual({ authorization: 'Bearer abc' });
    expect(mcpAuthHeaders('Bearer abc')).toEqual({ authorization: 'Bearer abc' });
    expect(mcpAuthHeaders('figd_123')).toEqual({ 'x-figma-token': 'figd_123' });
    expect(mcpAuthHeaders('figd_123', 'Authorization')).toEqual({ authorization: 'Bearer figd_123' });
    expect(mcpAuthHeaders('k', 'X-Api-Key')).toEqual({ 'x-api-key': 'k' });
    expect(() => mcpAuthHeaders('k', 'host')).toThrow(/authHeader/);
  });
});
