/**
 * Admin module end to end over REST + tRPC (Fastify inject) on the real Postgres (RLS), with a fake tool-gateway
 * IntegrationAdmin client and an in-process fake OIDC provider. Covers: invite/activate/deactivate (immediate
 * revocation), last-admin guard, self-elevation, role resolution into existing RBAC, API tokens, the SSO flow
 * (happy path, bad/replayed state, nonce, signature, expiry, audience, deactivated user), secret encryption with no
 * leakage, audit = event + entry, and cross-tenant isolation.
 */
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import superjson from 'superjson';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_CONFIG, INTEGRATION_GATEWAY, loadAdminConfig } from '../src/admin/admin.module.js';
import { FakeIntegrationGatewayClient } from '../src/admin/toolgateway.client.js';
import { AppModule, configureApp, createAdapter } from '../src/app.module.js';
import { FakeGuardClient } from '../src/clients/guard.client.js';
import { FakeOrchestratorClient } from '../src/clients/orchestrator.client.js';
import { testConfig } from '../src/config/config.js';
import { InMemoryOutboxSink } from '../src/events/outbox.js';
import { GUARD_CLIENT, ORCHESTRATOR_CLIENT, OUTBOX_SINK, PLATFORM_CONFIG } from '../src/tokens.js';
import { DB_URL } from './app-harness.js';
import { FakeOidcProvider } from './admin-fake-oidc.js';
import { uniqueTenant } from './helpers.js';

async function adminTablesReady(): Promise<boolean> {
  const c = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2000 });
  try { await c.connect(); return (await c.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0022_admin.sql'`)).rowCount === 1; } catch { return false; } finally { await c.end().catch(() => undefined); }
}
const up = await adminTablesReady();

const JIRA_TOKEN = 'jira-SUPER-secret-token-0123456789';
const SLACK_URL = 'https://hooks.slack.com/services/T000/B000/SECRETxyz123';
const REDIRECT = 'http://localhost:3000/api/auth/callback';

describe.skipIf(!up)('admin module (Postgres, REST + tRPC)', () => {
  let app: NestFastifyApplication;
  let gw: FakeIntegrationGatewayClient;
  const idp = new FakeOidcProvider();
  const A = uniqueTenant('adm'); const B = uniqueTenant('admb');
  const raw = new pg.Pool({ connectionString: DB_URL, max: 2 });

  beforeAll(async () => {
    await idp.start();
    gw = new FakeIntegrationGatewayClient();
    const cfg = testConfig({
      MSN_DATABASE_URL: DB_URL, MSN_PLATFORM_GRPC_PORT: '0', MSN_PLATFORM_GRPC_HOST: '127.0.0.1', MSN_BLOB_FS_ROOT: mkdtempSync(join(tmpdir(), 'msn-adm-')),
      MSN_AUTH_DEV_TOKENS: [`root=${A}:root:admin`, `ann=${A}:ann:admin`, `vic=${A}:vic:viewer`, `aud=${A}:audrey:auditor`, `rootB=${B}:rootb:admin`].join(','),
    });
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PLATFORM_CONFIG).useValue(cfg)
      .overrideProvider(GUARD_CLIENT).useValue(new FakeGuardClient())
      .overrideProvider(ORCHESTRATOR_CLIENT).useValue(new FakeOrchestratorClient())
      .overrideProvider(OUTBOX_SINK).useValue(new InMemoryOutboxSink())
      .overrideProvider(INTEGRATION_GATEWAY).useValue(gw)
      .overrideProvider(ADMIN_CONFIG).useValue(loadAdminConfig({ MSN_ADMIN_ROLE_CACHE_MS: '0' }))
      .compile();
    app = mod.createNestApplication<NestFastifyApplication>(createAdapter(), { logger: false });
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(async () => { await app?.close(); await idp.stop(); await raw.end(); });

  async function http(method: string, url: string, opts: { token?: string; body?: unknown; ua?: string } = {}) {
    const res = await app.getHttpAdapter().getInstance().inject({
      method: method as 'GET', url,
      headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(opts.ua ? { 'user-agent': opts.ua } : {}) },
      ...(opts.body !== undefined ? { payload: JSON.stringify(opts.body) } : {}),
    });
    let json: any; try { json = JSON.parse(res.body); } catch { json = undefined; }
    return { status: res.statusCode, json, body: res.body };
  }
  async function trpc(path: string, token: string, input?: unknown, mutation = false) {
    const res = await app.getHttpAdapter().getInstance().inject(mutation
      ? { method: 'POST', url: `/trpc/${path}`, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: JSON.stringify(superjson.serialize(input)) }
      : { method: 'GET', url: `/trpc/${path}${input !== undefined ? `?input=${encodeURIComponent(JSON.stringify(superjson.serialize(input)))}` : ''}`, headers: { authorization: `Bearer ${token}` } });
    const j = JSON.parse(res.body);
    return { status: res.statusCode, data: j.result ? superjson.deserialize(j.result.data) as any : undefined, error: j.error?.json };
  }
  const q = (sql: string, params: unknown[] = []) => raw.query(sql, params);

  let annId = ''; let rootId = '';
  let inviteToken = ''; let carolId = '';

  it('admin endpoints are admin-only (403 for viewer, 401 without credentials); permissions matrix is public to any user', async () => {
    expect((await http('GET', '/v1/admin/users')).status).toBe(401);
    expect((await http('GET', '/v1/admin/users', { token: 'vic' })).status).toBe(403);
    expect((await trpc('admin.users.list', 'vic')).status).toBe(403);
    const m = await trpc('admin.permissions', 'vic');
    expect(m.data.roles.map((r: { role: string }) => r.role)).toEqual(['viewer', 'member', 'lead', 'approver', 'admin', 'auditor']);
    expect(m.data.permissions.find((p: { id: string }) => p.id === 'admin.users.manage').grants.admin).toBe(true);
  });

  it('bootstrap: dev-token admins are provisioned on first admin use; the first one gets the bootstrap admin binding', async () => {
    const r = await http('GET', '/v1/admin/users', { token: 'root' });
    expect(r.status).toBe(200);
    await trpc('admin.teams.create', 'root', { name: 'Bootstrap check' }, true); // first mutation provisions `root`
    const me = await trpc('admin.me', 'root');
    rootId = me.data.userId;
    expect(me.data).toMatchObject({ tenantId: A, credential: 'dev', isAdmin: true });
    await trpc('admin.teams.list', 'ann');
    await trpc('admin.teams.create', 'ann', { name: 'Platform' }, true);
    annId = (await trpc('admin.me', 'ann')).data.userId;
    const users = (await http('GET', '/v1/admin/users', { token: 'root' })).json;
    expect(users.adminCount).toBe(1); // only root got the bootstrap binding; ann is admin by token claims only
    expect(users.items.find((u: { userId: string }) => u.userId === rootId).bindings[0]).toMatchObject({ role: 'admin', source: 'bootstrap' });
  });

  it('invite → single-use expiring token (hash stored) → accept → active user with a server-side session', async () => {
    const r = await http('POST', '/v1/admin/users', { token: 'root', body: { email: 'Carol@Example.com', displayName: 'Carol', roles: [{ role: 'member' }] } });
    expect(r.status).toBe(201);
    expect(r.json.user).toMatchObject({ email: 'carol@example.com', status: 'invited', effectiveRoles: ['member'] });
    inviteToken = r.json.invitationToken; carolId = r.json.user.userId;
    expect(inviteToken.startsWith('msninv.')).toBe(true);
    const row = (await q('SELECT token_hash, expires_at FROM admin.invitations WHERE user_id = $1', [carolId])).rows[0];
    expect(row.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(inviteToken).not.toContain(row.token_hash);
    expect(new Date(row.expires_at).getTime()).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    expect((await http('POST', '/v1/admin/users', { token: 'root', body: { email: 'carol@example.com', displayName: 'Dup' } })).status).toBe(409);
    // an invitation is not a bearer credential
    expect((await http('GET', '/v1/auth/me', { token: inviteToken })).status).toBe(401);
    const info = await http('POST', '/v1/auth/invitations/info', { body: { token: inviteToken } });
    expect(info.json).toMatchObject({ tenantId: A, email: 'carol@example.com', ssoEnabled: false });
    const acc = await http('POST', '/v1/auth/invitations/accept', { body: { token: inviteToken }, ua: 'vitest' });
    expect(acc.status).toBe(200);
    expect(acc.json).toMatchObject({ tenantId: A, userId: carolId });
    const me = await http('GET', '/v1/auth/me', { token: acc.json.sessionToken });
    expect(me.json).toMatchObject({ userId: carolId, roles: ['member'], credential: 'session', email: 'carol@example.com' });
    // single use
    expect((await http('POST', '/v1/auth/invitations/accept', { body: { token: inviteToken } })).status).toBe(401);
    // the session works on existing RBAC-protected APIs (member may create work items, not projects)
    expect((await http('POST', '/v1/projects', { token: acc.json.sessionToken, body: { name: 'nope' } })).status).toBe(403);
    expect((await http('GET', '/v1/projects', { token: acc.json.sessionToken })).status).toBe(200);
    // logout revokes the session server-side
    expect((await http('POST', '/v1/auth/logout', { token: acc.json.sessionToken })).json).toEqual({ revoked: true });
    expect((await http('GET', '/v1/auth/me', { token: acc.json.sessionToken })).status).toBe(401);
  });

  it('expired invitation is refused; resend issues a new token and revokes the old one', async () => {
    const r = await http('POST', '/v1/admin/users', { token: 'root', body: { email: 'dave@example.com', displayName: 'Dave' } });
    const davesFirst = r.json.invitationToken;
    const again = await http('POST', `/v1/admin/users/${r.json.user.userId}:resendInvitation`, { token: 'root' });
    expect(again.status).toBe(200);
    expect((await http('POST', '/v1/auth/invitations/accept', { body: { token: davesFirst } })).status).toBe(401);
    await q(`UPDATE admin.invitations SET expires_at = now() - interval '1 minute' WHERE invitation_id = $1`, [again.json.invitationId]);
    const res = await http('POST', '/v1/auth/invitations/accept', { body: { token: again.json.invitationToken } });
    expect(res.status).toBe(401);
    expect(res.json.detail).toMatch(/expired/);
  });

  it('role resolution: DB bindings feed the existing RBAC checks for dev tokens (claims ∪ bindings) and project-scoped roles', async () => {
    // vic is a viewer by token claims → cannot create projects
    expect((await http('POST', '/v1/projects', { token: 'vic', body: { name: 'x' } })).status).toBe(403);
    const vicProv = await http('GET', '/v1/auth/me', { token: 'vic' });
    expect(vicProv.json.userId).toBeNull();
    // dev principals get a directory row on their first admin use; vic never uses admin APIs, so seed the row directly
    const anyAdminRow = await q(`INSERT INTO admin.users (user_id, tenant_id, email, display_name, status, subject, idp, created_by) VALUES ($2, $1, 'vic@dev.invalid', 'Vic', 'active', 'vic', 'dev', 'test') RETURNING user_id`, [A, `usr_${ulid().toLowerCase()}`]);
    const vicId = anyAdminRow.rows[0].user_id;
    const g = await http('POST', '/v1/admin/role-bindings', { token: 'root', body: { subjectKind: 'user', subjectId: vicId, role: 'lead' } });
    expect(g.status).toBe(201);
    const prj = `adm-${A.slice(-8)}`;
    expect((await http('POST', '/v1/projects', { token: 'vic', body: { name: 'Vic project', projectId: prj } })).status).toBe(201);
    const me = (await http('GET', '/v1/auth/me', { token: 'vic' })).json;
    expect(me.roles).toEqual(expect.arrayContaining(['viewer', 'lead']));
    // project-scoped binding shows up as projectRoles only
    await http('DELETE', `/v1/admin/role-bindings/${g.json.bindingId}`, { token: 'root' });
    expect((await http('POST', '/v1/admin/role-bindings', { token: 'root', body: { subjectKind: 'user', subjectId: vicId, role: 'approver', projectId: prj } })).status).toBe(201);
    const me2 = (await http('GET', '/v1/auth/me', { token: 'vic' })).json;
    expect(me2.roles).toEqual(['viewer']);
    expect(me2.projectRoles).toEqual({ [prj]: ['approver'] });
    expect((await http('POST', '/v1/admin/role-bindings', { token: 'root', body: { subjectKind: 'user', subjectId: vicId, role: 'member', projectId: 'no-such-project' } })).status).toBe(404);
    // team bindings resolve for members
    const team = await http('POST', '/v1/admin/teams', { token: 'root', body: { name: 'Leads' } });
    await http('POST', `/v1/admin/role-bindings`, { token: 'root', body: { subjectKind: 'team', subjectId: team.json.teamId, role: 'lead' } });
    await http('POST', `/v1/admin/teams/${team.json.teamId}/members`, { token: 'root', body: { userId: vicId } });
    expect((await http('GET', '/v1/auth/me', { token: 'vic' })).json.roles).toEqual(expect.arrayContaining(['lead']));
  });

  it('no self-elevation: cannot grant to self, to a team one belongs to, or add oneself to a team', async () => {
    const r1 = await http('POST', '/v1/admin/role-bindings', { token: 'ann', body: { subjectKind: 'user', subjectId: annId, role: 'auditor' } });
    expect(r1.status).toBe(403);
    expect(r1.json.reason).toBe('SELF_ELEVATION');
    const team = await http('POST', '/v1/admin/teams', { token: 'root', body: { name: 'Ann team' } });
    expect((await http('POST', `/v1/admin/teams/${team.json.teamId}/members`, { token: 'ann', body: { userId: annId } })).json.reason).toBe('SELF_ELEVATION');
    await http('POST', `/v1/admin/teams/${team.json.teamId}/members`, { token: 'root', body: { userId: annId } });
    expect((await http('POST', '/v1/admin/role-bindings', { token: 'ann', body: { subjectKind: 'team', subjectId: team.json.teamId, role: 'auditor' } })).json.reason).toBe('SELF_ELEVATION');
    // non-admins cannot grant anything
    expect((await http('POST', '/v1/admin/role-bindings', { token: 'vic', body: { subjectKind: 'user', subjectId: annId, role: 'admin' } })).status).toBe(403);
  });

  it('last-admin guard: the only tenant admin cannot be unbound, deactivated or removed via its team', async () => {
    const users = (await http('GET', '/v1/admin/users', { token: 'ann' })).json;
    expect(users.adminCount).toBe(1);
    const rootBinding = users.items.find((u: { userId: string }) => u.userId === rootId).bindings.find((b: { role: string }) => b.role === 'admin');
    const r = await http('DELETE', `/v1/admin/role-bindings/${rootBinding.bindingId}`, { token: 'ann' });
    expect(r.status).toBe(409);
    expect(r.json.reason).toBe('LAST_ADMIN');
    expect((await http('POST', `/v1/admin/users/${rootId}:deactivate`, { token: 'ann', body: {} })).json.reason).toBe('LAST_ADMIN');
    expect((await http('POST', `/v1/admin/users/${rootId}:deactivate`, { token: 'root', body: {} })).json.reason).toBe('SELF');
    // with a second directory admin, the first can be removed
    const g = await http('POST', '/v1/admin/role-bindings', { token: 'root', body: { subjectKind: 'user', subjectId: annId, role: 'admin' } });
    expect(g.status).toBe(201);
    expect((await http('GET', '/v1/admin/users', { token: 'ann' })).json.adminCount).toBe(2);
    expect((await http('DELETE', `/v1/admin/role-bindings/${rootBinding.bindingId}`, { token: 'ann' })).status).toBe(200);
    // and now ann is the last one
    expect((await http('DELETE', `/v1/admin/role-bindings/${g.json.bindingId}`, { token: 'root' })).json.reason).toBe('LAST_ADMIN');
    await http('POST', '/v1/admin/role-bindings', { token: 'ann', body: { subjectKind: 'user', subjectId: rootId, role: 'admin' } });
  });

  it('API tokens: shown once (hash stored), scoped to ∩ owner roles, last-used tracked, revocable, expiring', async () => {
    const c = await http('POST', '/v1/admin/api-tokens', { token: 'root', body: { name: 'ci', serviceAccountName: 'CI bot', scopes: ['member'], expiresInDays: 30 } });
    expect(c.status).toBe(201);
    const tok = c.json.token as string;
    expect(c.json).toMatchObject({ tokenShownOnce: true, scopes: ['member'], status: 'active', ownerKind: 'service_account' });
    const list = (await http('GET', '/v1/admin/api-tokens', { token: 'root' })).json;
    expect(JSON.stringify(list)).not.toContain(tok.split('.')[3]);
    const row = (await q('SELECT token_hash FROM admin.api_tokens WHERE token_id = $1', [c.json.tokenId])).rows[0];
    expect(tok).not.toContain(row.token_hash);
    const me = await http('GET', '/v1/auth/me', { token: tok });
    expect(me.json).toMatchObject({ credential: 'api_token', roles: ['member'] });
    expect((await http('POST', '/v1/projects', { token: tok, body: { name: 'x' } })).status).toBe(403);
    expect((await q('SELECT last_used_at FROM admin.api_tokens WHERE token_id = $1', [c.json.tokenId])).rows[0].last_used_at).not.toBeNull();
    // scope exceeding the owner's roles is not effective
    const c2 = await http('POST', '/v1/admin/api-tokens', { token: 'root', body: { name: 'carol-pat', ownerUserId: carolId, scopes: ['admin'], expiresInDays: 1 } });
    expect((await http('GET', '/v1/auth/me', { token: c2.json.token })).json.roles).toEqual([]);
    expect((await http('GET', '/v1/admin/users', { token: c2.json.token })).status).toBe(403);
    // revoke → immediately refused
    expect((await http('DELETE', `/v1/admin/api-tokens/${c.json.tokenId}`, { token: 'root' })).status).toBe(200);
    expect((await http('GET', '/v1/auth/me', { token: tok })).status).toBe(401);
    // expiry
    await q(`UPDATE admin.api_tokens SET expires_at = now() - interval '1 second' WHERE token_id = $1`, [c2.json.tokenId]);
    expect((await http('GET', '/v1/auth/me', { token: c2.json.token })).json.detail).toMatch(/expired/);
    // a forged secret for a real token id fails
    const forged = c2.json.token.replace(/\.[^.]+$/, `.${'A'.repeat(43)}`);
    expect((await http('GET', '/v1/auth/me', { token: forged })).status).toBe(401);
  });

  let ssoSession = '';
  it('SSO config: validated JSON, client secret write-only and encrypted at rest', async () => {
    const put = await trpc('admin.sso.put', 'root', {
      enabled: true, issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, redirectUris: [REDIRECT],
      claimsMapping: { groupMappings: [{ group: 'eng', team: 'Engineering', roles: [{ role: 'member' }] }, { group: 'ops', roles: [{ role: 'approver' }] }] },
      sessionPolicy: { maxAgeSec: 3600, idleTimeoutSec: 600 },
    }, true);
    expect(put.error).toBeUndefined();
    expect(put.data).toMatchObject({ enabled: true, hasClientSecret: true, version: 1 });
    expect(JSON.stringify(put.data)).not.toContain(idp.clientSecret);
    const got = await http('GET', '/v1/admin/sso', { token: 'root' });
    expect(JSON.stringify(got.json)).not.toContain(idp.clientSecret);
    const sec = (await q(`SELECT envelope::text AS e FROM admin.secrets WHERE purpose = 'sso:client_secret' AND tenant_id = $1`, [A])).rows[0];
    expect(sec.e).not.toContain(idp.clientSecret);
    expect((await http('PUT', '/v1/admin/sso', { token: 'root', body: { enabled: true, issuer: idp.issuer, clientId: 'x', redirectUris: [REDIRECT], claimsMapping: { nope: 1 }, sessionPolicy: {} } })).status).toBe(400);
    expect((await http('GET', `/v1/auth/sso/info?tenant=${A}`)).json).toMatchObject({ ssoEnabled: true, provider: new URL(idp.issuer).host });
  });

  async function ssoLogin(opts: { tamper?: typeof idp.tamper; user?: Record<string, unknown>; invitationToken?: string } = {}) {
    if (opts.user) idp.user = opts.user;
    const s = await http('POST', '/v1/auth/sso/start', { body: { tenant: A, redirectUri: REDIRECT, returnTo: '/work', ...(opts.invitationToken ? { invitationToken: opts.invitationToken } : {}) } });
    expect(s.status).toBe(200);
    const au = new URL(s.json.authorizationUrl);
    expect(au.searchParams.get('code_challenge_method')).toBe('S256');
    expect(au.searchParams.get('nonce')).toBeTruthy();
    const { code, state } = await idp.authorize(s.json.authorizationUrl);
    expect(state).toBe(s.json.state);
    idp.tamper = opts.tamper ?? null;
    return { state, code, res: await http('POST', '/v1/auth/sso/callback', { body: { state, code }, ua: 'vitest-sso' }) };
  }

  it('SSO happy path: invited user signs in → activated + linked; groups → team + roles; session policy applied', async () => {
    const inv = await http('POST', '/v1/admin/users', { token: 'root', body: { email: 'alice@example.com', displayName: 'Alice' } });
    const { res } = await ssoLogin({ user: { sub: 'idp-alice', email: 'alice@example.com', email_verified: true, name: 'Alice E.', groups: ['eng'] } });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ purpose: 'login', tenantId: A, userId: inv.json.user.userId, returnTo: '/work' });
    ssoSession = res.json.sessionToken;
    expect(new Date(res.json.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(3600_000 + 5000);
    const me = (await http('GET', '/v1/auth/me', { token: ssoSession })).json;
    expect(me).toMatchObject({ credential: 'session', roles: ['member'], email: 'alice@example.com' });
    const u = (await http('GET', `/v1/admin/users/${inv.json.user.userId}`, { token: 'root' })).json.user;
    expect(u).toMatchObject({ status: 'active', subject: 'idp-alice', idp: 'oidc' });
    expect(u.teams.map((t: { name: string }) => t.name)).toEqual(['Engineering']);
    // group change on next login re-syncs (eng → ops): team dropped, approver added, member removed
    const second = await ssoLogin({ user: { sub: 'idp-alice', email: 'alice@example.com', email_verified: true, groups: ['ops'] } });
    expect((await http('GET', '/v1/auth/me', { token: second.res.json.sessionToken })).json.roles).toEqual(['approver']);
  });

  it('SSO rejects: bad state, replayed state, nonce, signature, expired token, wrong audience, uninvited and deactivated users', async () => {
    expect((await http('POST', '/v1/auth/sso/callback', { body: { state: `${Buffer.from(A).toString('base64url')}.forged-state-value`, code: 'x' } })).status).toBe(401);
    expect((await http('POST', '/v1/auth/sso/callback', { body: { state: 'garbage-without-tenant', code: 'x' } })).status).toBe(400);
    const ok = await ssoLogin({ user: { sub: 'idp-alice', email: 'alice@example.com', email_verified: true, groups: ['eng'] } });
    expect(ok.res.status).toBe(200);
    const replay = await http('POST', '/v1/auth/sso/callback', { body: { state: ok.state, code: ok.code } });
    expect(replay.status).toBe(401);
    expect(replay.json.detail).toMatch(/already used/);
    for (const [tamper, re] of [['nonce', /nonce/], ['signature', /signature/], ['expired', /expired/], ['aud', /audience/]] as const) {
      const r = await ssoLogin({ tamper });
      expect(r.res.status, tamper).toBe(401);
      expect(r.res.json.detail).toMatch(re);
    }
    const stranger = await ssoLogin({ user: { sub: 'idp-mallory', email: 'mallory@example.com', email_verified: true } });
    expect(stranger.res.status).toBe(403);
    // IdP error passthrough
    const s = await http('POST', '/v1/auth/sso/start', { body: { tenant: A, redirectUri: REDIRECT } });
    expect((await http('POST', '/v1/auth/sso/callback', { body: { state: s.json.state, error: 'access_denied' } })).json.detail).toMatch(/access_denied/);
    // unregistered redirect URI
    expect((await http('POST', '/v1/auth/sso/start', { body: { tenant: A, redirectUri: 'https://evil.example.com/cb' } })).status).toBe(400);
  });

  it('deactivate revokes sessions + tokens immediately and blocks future SSO and dev-token logins', async () => {
    const alice = (await http('GET', '/v1/admin/users', { token: 'root' })).json.items.find((u: { email: string }) => u.email === 'alice@example.com');
    const pat = await http('POST', '/v1/admin/api-tokens', { token: 'root', body: { name: 'alice-pat', ownerUserId: alice.userId, scopes: ['member'], expiresInDays: 5 } });
    expect((await http('GET', '/v1/auth/me', { token: pat.json.token })).status).toBe(200);
    const d = await http('POST', `/v1/admin/users/${alice.userId}:deactivate`, { token: 'root', body: { reason: 'left the company' } });
    expect(d.status).toBe(200);
    expect(d.json.status).toBe('deactivated');
    expect((await http('GET', '/v1/auth/me', { token: ssoSession })).status).toBe(401);
    expect((await http('GET', '/v1/auth/me', { token: pat.json.token })).status).toBe(401);
    const again = await ssoLogin({ user: { sub: 'idp-alice', email: 'alice@example.com', email_verified: true } });
    expect(again.res.json.detail).toMatch(/deactivated/);
    // dev-token principal deactivated in the directory is refused too
    const vic = (await http('GET', '/v1/admin/users', { token: 'root' })).json.items.find((u: { subject: string }) => u.subject === 'vic');
    await http('POST', `/v1/admin/users/${vic.userId}:deactivate`, { token: 'root', body: {} });
    expect((await http('GET', '/v1/projects', { token: 'vic' })).status).toBe(401);
    expect((await http('POST', `/v1/admin/users/${vic.userId}:reactivate`, { token: 'root' })).status).toBe(200);
    expect((await http('GET', '/v1/projects', { token: 'vic' })).status).toBe(200);
  });

  it('SSO test login (admin): no session, outcome stored on the config', async () => {
    const t = await trpc('admin.sso.startTest', 'root', { redirectUri: REDIRECT }, true);
    expect(new URL(t.data.authorizationUrl).searchParams.get('prompt')).toBe('login');
    idp.user = { sub: 'idp-test', email: 'tester@example.com', email_verified: true, groups: ['eng'] };
    const { code, state } = await idp.authorize(t.data.authorizationUrl);
    const r = await http('POST', '/v1/auth/sso/callback', { body: { state, code } });
    expect(r.json).toMatchObject({ purpose: 'test', ok: true, detail: { subject: 'idp-test', teams: ['Engineering'] } });
    expect(r.json.sessionToken).toBeUndefined();
    expect((await http('GET', '/v1/admin/sso', { token: 'root' })).json.config.lastTest).toMatchObject({ ok: true });
    const t2 = await trpc('admin.sso.startTest', 'root', { redirectUri: REDIRECT }, true);
    const a2 = await idp.authorize(t2.data.authorizationUrl);
    idp.tamper = 'signature';
    expect((await http('POST', '/v1/auth/sso/callback', { body: { state: a2.state, code: a2.code } })).json).toMatchObject({ purpose: 'test', ok: false, detail: { code: 'NEED_LOGIN' } });
  });

  let jiraId = '';
  it('integrations: write-only secrets (envelope-encrypted, never returned), validation, enable/disable events, test connection via the tool-gateway', async () => {
    const c = await trpc('admin.integrations.create', 'root', { kind: 'jira', name: 'Jira Cloud', config: { baseUrl: 'https://acme.atlassian.net', email: 'bot@acme.com' }, secret: JIRA_TOKEN }, true);
    expect(c.error).toBeUndefined();
    jiraId = c.data.integrationId;
    expect(c.data).toMatchObject({ kind: 'jira', enabled: false, hasSecret: true, health: { status: 'unknown' } });
    const slack = await http('POST', '/v1/admin/integrations', { token: 'root', body: { kind: 'slack_webhook', name: 'Slack #eng', config: { channelLabel: '#eng' }, secret: SLACK_URL } });
    expect(slack.status).toBe(201);
    // no secret anywhere in API responses, and not in plaintext at rest
    for (const body of [JSON.stringify(c.data), slack.body, (await http('GET', '/v1/admin/integrations', { token: 'root' })).body, (await http('GET', '/v1/admin/audit?limit=200', { token: 'root' })).body]) {
      expect(body).not.toContain(JIRA_TOKEN); expect(body).not.toContain('SECRETxyz123');
    }
    const rows = (await q(`SELECT s.envelope::text AS e FROM admin.secrets s JOIN admin.integrations i ON i.secret_ref = s.secret_id WHERE i.tenant_id = $1`, [A])).rows;
    expect(rows).toHaveLength(2);
    for (const r of rows) { expect(r.e).not.toContain(JIRA_TOKEN); expect(r.e).not.toContain('SECRETxyz123'); }
    const ev = (await q(`SELECT payload::text AS p FROM events.event_log WHERE tenant_id = $1 AND event_type LIKE 'admin.integration%'`, [A])).rows.map((r) => r.p).join('\n');
    expect(ev).not.toContain(JIRA_TOKEN);
    // validation
    expect((await http('POST', '/v1/admin/integrations', { token: 'root', body: { kind: 'mcp_server', name: 'evil', config: { serverName: 'x', url: 'https://m', transport: { kind: 'stdio', command: 'sh' } } } })).status).toBe(400);
    expect((await http('POST', '/v1/admin/integrations', { token: 'root', body: { kind: 'gitlab', name: 'GL', config: {} } })).status).toBe(201);
    const gl = (await http('GET', '/v1/admin/integrations', { token: 'root' })).json.items.find((i: { name: string }) => i.name === 'GL');
    expect((await http('POST', `/v1/admin/integrations/${gl.integrationId}:enable`, { token: 'root' })).json.reason).toBe('MISSING_SECRET');
    // enable/disable → events
    expect((await http('POST', `/v1/admin/integrations/${jiraId}:enable`, { token: 'root' })).json.enabled).toBe(true);
    // test connection → tool-gateway → health recorded
    gw.results.set(jiraId, { ok: false, detail: 'GET /rest/api/3/myself → 401', latencyMs: 87, checkedAt: new Date().toISOString(), probe: 'GET /rest/api/3/myself', itemCount: 0, code: 'NEED_LOGIN' });
    const t = await http('POST', `/v1/admin/integrations/${jiraId}:test`, { token: 'root' });
    expect(t.json).toMatchObject({ health: { status: 'unhealthy', latencyMs: 87 }, lastTest: { ok: false, code: 'NEED_LOGIN' } });
    expect(gw.calls.at(-1)).toEqual({ tenantId: A, integrationId: jiraId });
    gw.results.delete(jiraId);
    expect((await http('POST', `/v1/admin/integrations/${jiraId}:test`, { token: 'root' })).json.health.status).toBe('healthy');
    // connector directory: any member sees name / kind / on-off / health, never config or secret metadata
    // usage (Most used): agent calls through the gateway in the last 30 days, attributed via the backend id
    for (const [i, at] of [[1, 'now()'], [2, 'now()'], [3, "now() - interval '40 days'"]] as const) {
      await q(`INSERT INTO tools.invocations (invocation_id, tenant_id, tool_id, capability, backend, side_effect_class, input_hash, ok, trust, elapsed_ms, created_at)
               VALUES ($1, $2, 'issue.get', 'issue.get', 'jira', 'SE0', 'h', true, 'internal', 5, ${at})`, [`inv_dir_${A}_${i}`, A]);
    }
    const dir = await http('GET', '/v1/admin/integrations/directory', { token: 'vic' });
    expect(dir.status).toBe(200);
    expect(dir.json.canManage).toBe(false);
    expect(dir.json.items.find((i: { integrationId: string }) => i.integrationId === jiraId)).toEqual({ integrationId: jiraId, kind: 'jira', name: 'Jira Cloud', enabled: true, health: 'healthy', updatedAt: expect.any(String), uses30d: 2, lastUsedAt: expect.any(String) });
    expect(dir.body).not.toContain('acme.atlassian.net');
    expect(dir.body).not.toContain('hasSecret');
    expect((await trpc('admin.integrations.directory', 'root')).data).toMatchObject({ canManage: true });
    expect((await http('GET', '/v1/admin/integrations/directory')).status).toBe(401);
    // rotate secret: write-only, health reset
    const rot = await http('PATCH', `/v1/admin/integrations/${jiraId}`, { token: 'root', body: { secret: 'rotated-token-xyz' } });
    expect(rot.json).toMatchObject({ hasSecret: true, health: { status: 'unknown' } });
    expect(rot.body).not.toContain('rotated-token-xyz');
    expect(gw.invalidations).toContain(A);
    expect((await http('DELETE', `/v1/admin/integrations/${jiraId}`, { token: 'root' })).status).toBe(409); // still enabled
    expect((await http('POST', `/v1/admin/integrations/${jiraId}:disable`, { token: 'root' })).json.enabled).toBe(false);
    const types = (await q(`SELECT event_type FROM events.event_log WHERE tenant_id = $1 AND event_type LIKE 'admin.integration%' ORDER BY seq`, [A])).rows.map((r) => r.event_type);
    expect(types).toEqual(expect.arrayContaining(['admin.integration_created', 'admin.integration_enabled', 'admin.integration_tested', 'admin.integration_updated', 'admin.integration_disabled']));
  });

  it('audit: every admin change has an event and an audit entry referencing it; auditor can read, viewer cannot', async () => {
    const audit = await http('GET', '/v1/admin/audit?limit=500', { token: 'aud' });
    expect(audit.status).toBe(200);
    const actions = new Set(audit.json.items.map((e: { action: string }) => e.action));
    for (const a of ['user_invited', 'user_activated', 'user_deactivated', 'role_granted', 'role_revoked', 'team_created', 'api_token_created', 'api_token_revoked', 'sso_config_updated', 'session_created', 'integration_enabled']) expect(actions, a).toContain(a);
    const ids = audit.json.items.map((e: { eventId: string }) => e.eventId);
    const evs = (await q('SELECT event_id, event_type FROM events.event_log WHERE tenant_id = $1 AND event_id = ANY($2::text[])', [A, ids])).rows;
    expect(evs).toHaveLength(ids.length);
    expect((await http('GET', '/v1/admin/audit', { token: 'vic' })).status).toBe(403);
    // append-only for the application role
    const c = await raw.connect();
    try {
      await c.query('BEGIN'); await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [A]); await c.query('SET LOCAL ROLE aeip_app');
      await expect(c.query('DELETE FROM admin.audit_log')).rejects.toThrow(/permission denied/);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });

  it('cross-tenant isolation: tenant B sees none of A (API and RLS), cannot use A credentials or invitations', async () => {
    expect((await http('GET', '/v1/admin/users', { token: 'rootB' })).json.items).toEqual([]);
    expect((await http('GET', '/v1/admin/integrations', { token: 'rootB' })).json.items).toEqual([]);
    expect((await http('GET', '/v1/admin/sso', { token: 'rootB' })).json.config).toBeNull();
    expect((await http('GET', `/v1/admin/users/${carolId}`, { token: 'rootB' })).status).toBe(404);
    expect((await http('POST', `/v1/admin/users/${carolId}:deactivate`, { token: 'rootB', body: {} })).status).toBe(404);
    expect((await http('POST', `/v1/admin/integrations/${jiraId}:enable`, { token: 'rootB' })).status).toBe(404);
    expect((await http('POST', '/v1/admin/role-bindings', { token: 'rootB', body: { subjectKind: 'user', subjectId: carolId, role: 'admin' } })).status).toBe(404);
    // B's audit trail holds only B's own provisioning of rootB
    expect((await http('GET', '/v1/admin/audit', { token: 'rootB' })).json.items.map((e: { action: string; actor: string }) => `${e.action}:${e.actor}`)).toEqual(['user_provisioned:human:rootb']);
    // a credential minted for A cannot be re-labelled for B: the tenant is inside the token and the hash lookup is RLS-scoped
    const t = await http('POST', '/v1/admin/api-tokens', { token: 'root', body: { name: 'x', ownerUserId: carolId, scopes: ['member'], expiresInDays: 1 } });
    const [, , id, secret] = t.json.token.split('.');
    expect((await http('GET', '/v1/auth/me', { token: `msnpat.${Buffer.from(B).toString('base64url')}.${id}.${secret}` })).status).toBe(401);
    // RLS directly under aeip_app
    const c = await raw.connect();
    try {
      await c.query('BEGIN'); await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [B]); await c.query('SET LOCAL ROLE aeip_app');
      for (const tbl of ['users', 'invitations', 'teams', 'team_members', 'role_bindings', 'sessions', 'api_tokens', 'secrets', 'sso_configs', 'oidc_login_states', 'integrations', 'audit_log']) {
        expect((await c.query(`SELECT count(*)::int AS n FROM admin.${tbl} WHERE tenant_id = $1`, [A])).rows[0].n, tbl).toBe(0);
      }
      await expect(c.query(`INSERT INTO admin.teams (team_id, tenant_id, name, created_by) VALUES ('team_x', $1, 'x', 'x')`, [A])).rejects.toThrow(/row-level security/);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
