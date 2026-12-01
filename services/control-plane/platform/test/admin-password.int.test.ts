/**
 * Password sign-in + self-service account (migration 0025) over REST + tRPC on the real Postgres (RLS):
 * set password on invitation, policy checks, login, generic failures, lockout (+ audit), rate limit, admin-issued
 * single-use reset links, password change (current password, other sessions revoked), own sessions, auth policy guards,
 * RBAC, and that reset links are not bearer credentials.
 */
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import superjson from 'superjson';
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
import { uniqueTenant } from './helpers.js';

async function ready(): Promise<boolean> {
  const c = new pg.Client({ connectionString: DB_URL, connectionTimeoutMillis: 2000 });
  try { await c.connect(); return (await c.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0025_password_auth.sql'`)).rowCount === 1; } catch { return false; } finally { await c.end().catch(() => undefined); }
}
const up = await ready();

const GOOD = 'correct horse battery 42';
const NEWER = 'an even longer passphrase 7';

describe.skipIf(!up)('password sign-in + my account (Postgres, REST + tRPC)', () => {
  let app: NestFastifyApplication;
  const T = uniqueTenant('pwd');
  const raw = new pg.Pool({ connectionString: DB_URL, max: 2 });
  const q = (sql: string, params: unknown[] = []) => raw.query(sql, params);

  beforeAll(async () => {
    const cfg = testConfig({
      MSN_DATABASE_URL: DB_URL, MSN_PLATFORM_GRPC_PORT: '0', MSN_PLATFORM_GRPC_HOST: '127.0.0.1', MSN_BLOB_FS_ROOT: mkdtempSync(join(tmpdir(), 'msn-pwd-')),
      MSN_AUTH_DEV_TOKENS: [`root=${T}:root:admin`, `vic=${T}:vic:viewer`].join(','),
    });
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PLATFORM_CONFIG).useValue(cfg)
      .overrideProvider(GUARD_CLIENT).useValue(new FakeGuardClient())
      .overrideProvider(ORCHESTRATOR_CLIENT).useValue(new FakeOrchestratorClient())
      .overrideProvider(OUTBOX_SINK).useValue(new InMemoryOutboxSink())
      .overrideProvider(INTEGRATION_GATEWAY).useValue(new FakeIntegrationGatewayClient())
      .overrideProvider(ADMIN_CONFIG).useValue(loadAdminConfig({ MSN_ADMIN_ROLE_CACHE_MS: '0', MSN_ADMIN_SCRYPT_LOGN: '10', MSN_ADMIN_LOGIN_RATE_ACCOUNT: '40' }))
      .compile();
    app = mod.createNestApplication<NestFastifyApplication>(createAdapter(), { logger: false });
    await configureApp(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });
  afterAll(async () => { await app?.close(); await raw.end(); });

  async function http(method: string, url: string, opts: { token?: string; body?: unknown } = {}) {
    const res = await app.getHttpAdapter().getInstance().inject({
      method: method as 'GET', url,
      headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), 'user-agent': 'vitest' },
      ...(opts.body !== undefined ? { payload: JSON.stringify(opts.body) } : {}),
    });
    let json: any; try { json = JSON.parse(res.body); } catch { json = undefined; }
    return { status: res.statusCode, json };
  }
  async function trpc(path: string, token: string, input?: unknown, mutation = false) {
    const res = await app.getHttpAdapter().getInstance().inject(mutation
      ? { method: 'POST', url: `/trpc/${path}`, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: JSON.stringify(superjson.serialize(input)) }
      : { method: 'GET', url: `/trpc/${path}`, headers: { authorization: `Bearer ${token}` } });
    const j = JSON.parse(res.body);
    return { status: res.statusCode, data: j.result ? superjson.deserialize(j.result.data) as any : undefined, error: j.error?.json };
  }
  const login = (email: string, password: string) => http('POST', '/v1/auth/password/login', { body: { tenant: T, email, password } });

  let erinId = ''; let session1 = '';

  it('invitation: password is optional, checked against the policy, and opens a password session', async () => {
    const inv = await http('POST', '/v1/admin/users', { token: 'root', body: { email: 'erin@example.com', displayName: 'Erin', roles: [{ role: 'member' }] } });
    expect(inv.status).toBe(201);
    erinId = inv.json.user.userId;
    const info = await http('POST', '/v1/auth/invitations/info', { body: { token: inv.json.invitationToken } });
    expect(info.json).toMatchObject({ passwordLogin: true, minPasswordLength: 12, ssoEnabled: false });
    expect((await http('GET', `/v1/auth/sso/info?tenant=${T}`)).json).toMatchObject({ ssoEnabled: false, passwordLogin: true });

    const weak = await http('POST', '/v1/auth/invitations/accept', { body: { token: inv.json.invitationToken, password: 'short' } });
    expect(weak.status).toBe(400);
    expect((await http('POST', '/v1/auth/invitations/accept', { body: { token: inv.json.invitationToken, password: 'erin@example.com-1234' } })).status).toBe(400); // contains e-mail name
    // the failed attempts did not consume the invitation
    const ok = await http('POST', '/v1/auth/invitations/accept', { body: { token: inv.json.invitationToken, password: GOOD } });
    expect(ok.status).toBe(200);
    session1 = ok.json.sessionToken;
    const row = (await q(`SELECT hash FROM admin.password_credentials WHERE user_id = $1`, [erinId])).rows[0];
    expect(row.hash.startsWith('scrypt$10$8$1$')).toBe(true);
    expect(row.hash).not.toContain(GOOD);
    expect((await q(`SELECT auth_method FROM admin.sessions WHERE user_id = $1`, [erinId])).rows[0].auth_method).toBe('password');
    expect((await http('GET', '/v1/auth/me', { token: session1 })).json).toMatchObject({ userId: erinId, roles: ['member'], credential: 'session' });
  });

  it('login: success opens a session; every failure is the same generic 401', async () => {
    const r = await login('ERIN@example.com', GOOD);
    expect(r.status).toBe(200);
    expect(r.json.sessionToken.startsWith('msnses.')).toBe(true);
    const wrong = await login('erin@example.com', 'wrong password here');
    const unknown = await login('nobody@example.com', GOOD);
    expect(wrong.status).toBe(401); expect(unknown.status).toBe(401);
    expect(wrong.json.detail).toBe(unknown.json.detail);
    // a deactivated user cannot sign in either (same message)
    const inv = await http('POST', '/v1/admin/users', { token: 'root', body: { email: 'gone@example.com', displayName: 'Gone' } });
    await http('POST', '/v1/auth/invitations/accept', { body: { token: inv.json.invitationToken, password: GOOD } });
    expect((await http('POST', `/v1/admin/users/${inv.json.user.userId}:deactivate`, { token: 'root', body: {} })).status).toBe(200);
    expect((await login('gone@example.com', GOOD)).json.detail).toBe(wrong.json.detail);
  });

  it('lockout after the threshold (audited), cleared by an admin reset link', async () => {
    await q(`UPDATE admin.password_credentials SET failed_attempts = 0 WHERE user_id = $1`, [erinId]);
    for (let i = 0; i < 5; i++) expect((await login('erin@example.com', `bad attempt ${i} xx`)).status).toBe(401);
    expect((await login('erin@example.com', GOOD)).status).toBe(401); // locked: even the right password fails
    const locked = (await q(`SELECT locked_until FROM admin.password_credentials WHERE user_id = $1`, [erinId])).rows[0];
    expect(new Date(locked.locked_until).getTime()).toBeGreaterThan(Date.now());
    expect((await q(`SELECT 1 FROM admin.audit_log WHERE tenant_id = $1 AND action = 'password_locked' AND target_id = $2`, [T, erinId])).rowCount).toBe(1);
    const users = await trpc('admin.users.list', 'root');
    expect(users.data.items.find((u: { userId: string }) => u.userId === erinId).password).toMatchObject({ hasPassword: true });
    expect(users.data.items.find((u: { userId: string }) => u.userId === erinId).password.lockedUntil).not.toBeNull();

    // RBAC: only admins issue reset links
    expect((await http('POST', `/v1/admin/users/${erinId}:resetPassword`, { token: 'vic', body: {} })).status).toBe(403);
    const rst = await trpc('admin.users.resetPassword', 'root', { id: erinId }, true);
    expect(rst.data.resetToken.startsWith('msnrst.')).toBe(true);
    // a reset link is not a bearer credential
    expect((await http('GET', '/v1/auth/me', { token: rst.data.resetToken })).status).toBe(401);
    expect((await http('POST', '/v1/auth/password/reset/info', { body: { token: rst.data.resetToken } })).json).toMatchObject({ email: 'erin@example.com', minPasswordLength: 12 });
    expect((await http('POST', '/v1/auth/password/reset', { body: { token: rst.data.resetToken, password: 'tooshort' } })).status).toBe(400);
    const done = await http('POST', '/v1/auth/password/reset', { body: { token: rst.data.resetToken, password: NEWER } });
    expect(done.status).toBe(200);
    expect((await http('GET', '/v1/auth/me', { token: session1 })).status).toBe(401); // earlier sessions revoked
    expect((await http('POST', '/v1/auth/password/reset', { body: { token: rst.data.resetToken, password: NEWER } })).status).toBe(401); // single use
    expect((await login('erin@example.com', GOOD)).status).toBe(401);
    expect((await login('erin@example.com', NEWER)).status).toBe(200);
    session1 = done.json.sessionToken;
  });

  it('my account: security info, own sessions, revoke others / one, change password (current password required)', async () => {
    const other = (await login('erin@example.com', NEWER)).json.sessionToken;
    const sec = await trpc('admin.mySecurity', session1);
    expect(sec.data).toMatchObject({ hasPassword: true, passwordLoginEnabled: true, canChangePassword: true, user: { email: 'erin@example.com' } });
    const mine = await http('GET', '/v1/auth/me/sessions', { token: session1 });
    expect(mine.json.items.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
    expect(mine.json.items.every((s: { userId: string }) => s.userId === erinId)).toBe(true);
    // API / dev tokens cannot manage sessions or passwords
    expect((await http('GET', '/v1/auth/me/sessions', { token: 'root' })).status).toBe(403);

    expect((await http('PUT', '/v1/auth/me/password', { token: session1, body: { currentPassword: 'not it at all', newPassword: GOOD } })).status).toBe(403);
    expect((await http('PUT', '/v1/auth/me/password', { token: session1, body: { newPassword: GOOD } })).status).toBe(403);
    expect((await http('PUT', '/v1/auth/me/password', { token: session1, body: { currentPassword: NEWER, newPassword: GOOD } })).status).toBe(200);
    expect((await http('GET', '/v1/auth/me', { token: other })).status).toBe(401); // other session revoked
    expect((await http('GET', '/v1/auth/me', { token: session1 })).status).toBe(200); // current kept

    const third = (await login('erin@example.com', GOOD)).json.sessionToken;
    expect((await http('POST', '/v1/auth/me/sessions/revoke-others', { token: session1 })).json).toEqual({ revoked: 1 });
    expect((await http('GET', '/v1/auth/me', { token: third })).status).toBe(401);
    const curId = (await http('GET', '/v1/auth/me', { token: session1 })).json.sessionId;
    const rootSessions = await http('GET', `/v1/admin/users/${erinId}`, { token: 'root' });
    expect(rootSessions.status).toBe(200);
    expect((await http('DELETE', '/v1/auth/me/sessions/ses_00000000000000000000000000', { token: session1 })).status).toBe(404);
    expect((await http('DELETE', `/v1/auth/me/sessions/${curId}`, { token: session1 })).json).toMatchObject({ ok: true, current: true });
    expect((await http('GET', '/v1/auth/me', { token: session1 })).status).toBe(401);
    session1 = (await login('erin@example.com', GOOD)).json.sessionToken;
    expect((await http('PATCH', '/v1/auth/me/profile', { token: session1, body: { title: 'Engineer' } })).status).toBe(200);
  });

  it('my activity: only the own events of the caller, per day, with streaks; bad time zones fall back to UTC', async () => {
    const root = await http('GET', '/v1/auth/me/activity?days=30&tz=Asia/Ho_Chi_Minh', { token: 'root' });
    expect(root.status).toBe(200);
    expect(root.json).toMatchObject({ timeZone: 'Asia/Ho_Chi_Minh', days: 30, currentStreak: 1, longestStreak: 1 });
    expect(root.json.lifetime).toBeGreaterThan(0);
    expect(root.json.daily).toEqual([{ date: root.json.today, count: root.json.lifetime }]);
    expect(root.json.byKind[0]).toMatchObject({ kind: 'admin' });
    const vic = await http('GET', "/v1/auth/me/activity?tz=UTC';--", { token: 'vic' });
    expect(vic.json).toMatchObject({ timeZone: 'UTC', lifetime: 0, daily: [], busiestDay: null, currentStreak: 0 });
    expect((await http('GET', '/v1/auth/me/activity?days=5000', { token: 'vic' })).status).toBe(400);
    expect((await http('GET', '/v1/auth/me/activity')).status).toBe(401);
  });

  it('auth policy: admin-only; cannot disable passwords without SSO; minimum length and disable take effect', async () => {
    expect((await http('GET', '/v1/admin/auth-policy', { token: 'vic' })).status).toBe(403);
    const cur = await http('GET', '/v1/admin/auth-policy', { token: 'root' });
    expect(cur.json).toMatchObject({ passwordLogin: true, minPasswordLength: 12, version: 0 });
    const off = await http('PUT', '/v1/admin/auth-policy', { token: 'root', body: { passwordLogin: false } });
    expect(off.status).toBe(409);
    const v1 = await http('PUT', '/v1/admin/auth-policy', { token: 'root', body: { passwordLogin: true, minPasswordLength: 20, expectedVersion: 0 } });
    expect(v1.json).toMatchObject({ minPasswordLength: 20, version: 1 });
    expect((await http('PUT', '/v1/admin/auth-policy', { token: 'root', body: { passwordLogin: true, expectedVersion: 0 } })).status).toBe(409);
    expect((await http('PUT', '/v1/auth/me/password', { token: session1, body: { currentPassword: GOOD, newPassword: 'nineteen chars xxxx' } })).status).toBe(400);
    // with SSO enabled, password sign-in can be turned off and login then refuses
    await q(`INSERT INTO admin.sso_configs (tenant_id, enabled, issuer, client_id, scopes, redirect_uris, claims_mapping, session_policy, updated_by)
             VALUES ($1, true, 'https://idp.example.com', 'c', '{openid}', '{}', '{}'::jsonb, '{}'::jsonb, 'test')`, [T]);
    expect((await http('PUT', '/v1/admin/auth-policy', { token: 'root', body: { passwordLogin: false } })).status).toBe(200);
    expect((await login('erin@example.com', GOOD)).status).toBe(403);
    expect((await http('GET', `/v1/auth/sso/info?tenant=${T}`)).json).toMatchObject({ ssoEnabled: true, passwordLogin: false });
    expect((await http('POST', `/v1/admin/users/${erinId}:resetPassword`, { token: 'root', body: {} })).status).toBe(409);
  });

  it('rate limit per account (in-process) answers 429', async () => {
    const inv = await http('POST', '/v1/admin/users', { token: 'root', body: { email: 'ratey@example.com', displayName: 'Ratey' } });
    expect(inv.status).toBe(201);
    let last = 0;
    for (let i = 0; i < 42; i++) last = (await login('ratey@example.com', `whatever pass ${i}`)).status;
    expect(last).toBe(429);
  });
});
