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
  try { await c.connect(); return (await c.query(`SELECT 1 FROM public.schema_migrations WHERE id = '0031_login_directory.sql'`)).rowCount === 1; } catch { return false; } finally { await c.end().catch(() => undefined); }
}
const up = await ready();

const GOOD = 'correct horse battery 42';
const NEWER = 'an even longer passphrase 7';

describe.skipIf(!up)('e-mail-only password sign-in: organization found from the e-mail (Postgres, REST)', () => {
  let app: NestFastifyApplication;
  const T = uniqueTenant('lgn'); const U = uniqueTenant('lgn');
  const raw = new pg.Pool({ connectionString: DB_URL, max: 2 });
  const q = (sql: string, params: unknown[] = []) => raw.query(sql, params);

  beforeAll(async () => {
    const cfg = testConfig({
      MSN_DATABASE_URL: DB_URL, MSN_PLATFORM_GRPC_PORT: '0', MSN_PLATFORM_GRPC_HOST: '127.0.0.1', MSN_BLOB_FS_ROOT: mkdtempSync(join(tmpdir(), 'msn-lgn-')),
      MSN_AUTH_DEV_TOKENS: [`root=${T}:root:admin`, `uroot=${U}:root:admin`].join(','),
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
  const login = (body: Record<string, string>) => http('POST', '/v1/auth/password/login', { body });
  // login_directory is global (not tenant-scoped): use e-mails unique to this run
  const tag = T.slice(4).replace(/[^a-z0-9]/g, '');
  const ann = `ann-${tag}@example.com`; const bob = `bob-${tag}@example.com`;

  async function enrol(token: string, email: string, password: string) {
    const inv = await http('POST', '/v1/admin/users', { token, body: { email, displayName: email.split('@')[0], roles: [{ role: 'member' }] } });
    expect(inv.status).toBe(201);
    expect((await http('POST', '/v1/auth/invitations/accept', { body: { token: inv.json.invitationToken, password } })).status).toBe(200);
  }

  it('signs in with e-mail + password only; the organization comes from the e-mail', async () => {
    await enrol('root', ann, GOOD);
    expect((await q('SELECT tenant_id FROM admin.login_directory WHERE email = $1', [ann])).rows).toEqual([{ tenant_id: T }]);
    const ok = await login({ email: ann.toUpperCase(), password: GOOD });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ tenantId: T });
    expect(ok.json.sessionToken).toBeTruthy();
  });

  it('wrong password and unknown e-mail get the same generic 401', async () => {
    const bad = await login({ email: ann, password: 'not the password at all' });
    const unknown = await login({ email: `nobody-${tag}@example.com`, password: GOOD });
    expect(bad.status).toBe(401); expect(unknown.status).toBe(401);
    expect(bad.json.detail).toBe(unknown.json.detail);
  });

  it('account in two organizations: the password picks the org; same password in both → ORG_CHOICE_REQUIRED', async () => {
    await enrol('root', bob, GOOD);
    await enrol('uroot', bob, NEWER);
    expect((await login({ email: bob, password: NEWER })).json).toMatchObject({ tenantId: U });
    expect((await login({ email: bob, password: GOOD })).json).toMatchObject({ tenantId: T });

    await enrol('uroot', ann, GOOD);
    const both = await login({ email: ann, password: GOOD });
    expect(both.status).toBe(409);
    expect(both.json.reason).toBe('ORG_CHOICE_REQUIRED');
    expect(both.json.errors.organizations.map((o: { tenantId: string }) => o.tenantId).sort()).toEqual([T, U].sort());
    expect((await login({ tenant: U, email: ann, password: GOOD })).json).toMatchObject({ tenantId: U });
  });

  it('a wrong password counts as a failure in every candidate organization; a match in one does not penalise the other', async () => {
    await login({ email: bob, password: 'definitely wrong pass' });
    const fails = (await q(`SELECT u.tenant_id, p.failed_attempts FROM admin.password_credentials p JOIN admin.users u USING (user_id) WHERE u.email = $1 ORDER BY u.tenant_id`, [bob])).rows;
    expect(fails.every((r) => Number(r.failed_attempts) === 1)).toBe(true);
    expect((await login({ email: bob, password: NEWER })).status).toBe(200);
    const after = (await q(`SELECT u.tenant_id, p.failed_attempts FROM admin.password_credentials p JOIN admin.users u USING (user_id) WHERE u.email = $1`, [bob])).rows;
    expect(Object.fromEntries(after.map((r) => [r.tenant_id, Number(r.failed_attempts)]))).toEqual({ [T]: 1, [U]: 0 });
  });
});
