/** Admin module — pure units: envelope crypto, credentials, PKCE, permission table, claims mapping, OIDC client. */
import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdminController } from '../src/admin/admin.controller.js';
import { redact } from '../src/admin/audit.js';
import { mapClaims } from '../src/admin/claims.js';
import { hashMatches, loadKeyring, mintCredential, open, parseCredential, pkcePair, seal } from '../src/admin/crypto.js';
import { RoleCache } from '../src/admin/identity.js';
import { OidcClient } from '../src/admin/oidc.js';
import { can, hasProjectRole, PERMISSIONS, permissionMatrix, rolesFor } from '../src/admin/permissions.js';
import { ClaimsMappingSchema, CreateApiTokenInput, IntegrationConfigSchemas, PutSsoConfigInput, SessionPolicySchema, validateSecret } from '../src/admin/schemas.js';
import { ProjectsController, SpecsController } from '../src/api/controllers.js';
import { ROLES as ROLES_KEY } from '../src/api/http.js';
import { FakeOidcProvider } from './admin-fake-oidc.js';

const KEK = Buffer.alloc(32, 7).toString('base64');

describe('envelope encryption (KMS-like, KEK from env)', () => {
  const ring = loadKeyring({ MSN_ENV: 'prod', MSN_ADMIN_KEK: KEK, MSN_ADMIN_KEK_ID: 'k1' });
  it('round-trips; ciphertext contains no plaintext; fresh DEK + IV per seal', () => {
    const e1 = seal(ring, 'acme', 'integration:jira#sec_1', 'jira-api-token-123');
    const e2 = seal(ring, 'acme', 'integration:jira#sec_1', 'jira-api-token-123');
    expect(open(ring, 'acme', 'integration:jira#sec_1', e1)).toBe('jira-api-token-123');
    expect(JSON.stringify(e1)).not.toContain('jira-api-token-123');
    expect(e1.ct).not.toBe(e2.ct);
    expect(e1.wrappedDek).not.toBe(e2.wrappedDek);
    expect(e1).toMatchObject({ v: 1, kid: 'k1', alg: 'A256GCM+A256GCMKW' });
  });
  it('is bound to tenant + purpose (AAD) and detects tampering', () => {
    const e = seal(ring, 'acme', 'p#1', 's3cret');
    expect(() => open(ring, 'globex', 'p#1', e)).toThrow(/failed authentication/);
    expect(() => open(ring, 'acme', 'p#2', e)).toThrow(/failed authentication/);
    const bad = { ...e, ct: Buffer.from('xxxxxx').toString('base64url') };
    expect(() => open(ring, 'acme', 'p#1', bad)).toThrow(/failed authentication/);
  });
  it('rotation: old envelopes open with MSN_ADMIN_KEK_PREVIOUS; new ones use the active kid', () => {
    const e = seal(ring, 'acme', 'p', 'v');
    const rotated = loadKeyring({ MSN_ENV: 'prod', MSN_ADMIN_KEK: Buffer.alloc(32, 9).toString('base64'), MSN_ADMIN_KEK_ID: 'k2', MSN_ADMIN_KEK_PREVIOUS: `k1:${KEK}` });
    expect(open(rotated, 'acme', 'p', e)).toBe('v');
    expect(seal(rotated, 'acme', 'p', 'v').kid).toBe('k2');
    expect(() => open(loadKeyring({ MSN_ENV: 'prod', MSN_ADMIN_KEK: Buffer.alloc(32, 9).toString('base64') }), 'acme', 'p', e)).toThrow(/no key-encryption key/);
  });
  it('a KEK is mandatory in staging/prod; dev key only in local/dev/test; wrong length refused', () => {
    expect(() => loadKeyring({ MSN_ENV: 'prod' })).toThrow(/required/);
    expect(() => loadKeyring({ MSN_ENV: 'staging' })).toThrow(/required/);
    expect(loadKeyring({ MSN_ENV: 'test' }).activeKid).toBe('dev-kek');
    expect(() => loadKeyring({ MSN_ENV: 'test', MSN_ADMIN_KEK: 'c2hvcnQ=' })).toThrow(/32 bytes/);
  });
});

describe('opaque credentials and PKCE', () => {
  it('mint → parse; only the hash is needed to verify; tenant travels in the token', () => {
    const { token, hash } = mintCredential('msnpat', 'acme:eu', 'pat_01jabcdefghjkmnpqrstvwxyz0');
    const c = parseCredential(token)!;
    expect(c).toMatchObject({ kind: 'msnpat', tenantId: 'acme:eu', id: 'pat_01jabcdefghjkmnpqrstvwxyz0' });
    expect(hashMatches(c.secret, hash)).toBe(true);
    expect(hashMatches(`${c.secret}x`, hash)).toBe(false);
    expect(token).not.toContain(hash);
    expect(parseCredential('dev-acme')).toBeNull();
    expect(parseCredential('a.b.c')).toBeNull();
    expect(parseCredential(token.replace('msnpat', 'msnxxx'))).toBeNull();
  });
  it('PKCE S256: challenge = b64url(sha256(verifier)), verifier 43..128 chars', () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'));
  });
  it('redact() strips secret-looking string fields from audit payloads', () => {
    expect(redact({ name: 'x', clientSecret: 'abc', nested: { apiToken: 't', ok: true }, hasSecret: true })).toEqual({ name: 'x', clientSecret: '[redacted]', nested: { apiToken: '[redacted]', ok: true }, hasSecret: true });
  });
  it('RoleCache expires and invalidates per tenant', () => {
    let now = 0;
    const c = new RoleCache(1000, () => now);
    c.set('a\u0000x', null); c.set('b\u0000x', null);
    expect(c.get('a\u0000x')).toBeDefined();
    c.invalidateTenant('a');
    expect(c.get('a\u0000x')).toBeUndefined();
    now = 2000;
    expect(c.get('b\u0000x')).toBeUndefined();
  });
});

describe('permission table (server source of the roles matrix)', () => {
  it('matrix applies the hasRole implications (admin ⊃ lead ⊃ member; admin ⊃ approver)', () => {
    const m = permissionMatrix();
    const row = (id: string) => m.permissions.find((p) => p.id === id)!.grants;
    expect(row('platform.read')).toEqual({ viewer: true, member: true, lead: true, approver: true, admin: true, auditor: true });
    expect(row('work.write')).toMatchObject({ viewer: false, member: true, lead: true, admin: true, auditor: false });
    expect(row('specs.approve')).toMatchObject({ member: false, lead: true, approver: true, admin: true });
    expect(row('admin.users.manage')).toMatchObject({ lead: false, approver: false, admin: true, auditor: false });
    expect(row('admin.audit.read')).toMatchObject({ admin: true, auditor: true, lead: false });
    expect(can(['platform-admin'], 'admin.sso.manage')).toBe(true);
  });
  it('matches the RBAC metadata of the REST controllers (no silent drift)', () => {
    const meta = (cls: { prototype: object }, m: string) => Reflect.getMetadata(ROLES_KEY, (cls.prototype as Record<string, unknown>)[m] as object) as string[];
    expect(meta(ProjectsController, 'create')).toEqual(rolesFor('projects.manage'));
    expect(meta(SpecsController, 'approve')).toEqual(rolesFor('specs.approve'));
    expect(meta(AdminController, 'invite')).toEqual(rolesFor('admin.users.manage'));
    expect(meta(AdminController, 'createToken')).toEqual(rolesFor('admin.tokens.manage'));
    expect(meta(AdminController, 'audit')).toEqual(rolesFor('admin.audit.read'));
    expect(new Set(PERMISSIONS.map((p) => p.id)).size).toBe(PERMISSIONS.length);
  });
  it('project-scoped roles extend tenant roles only on that project', () => {
    const ctx = { roles: ['viewer'], projectRoles: { p1: ['lead'] } };
    expect(hasProjectRole(ctx, 'p1', ['lead'])).toBe(true);
    expect(hasProjectRole(ctx, 'p2', ['lead'])).toBe(false);
  });
});

describe('schemas', () => {
  it('claims mapping + session policy validate; defaults applied; unknown keys rejected', () => {
    const m = ClaimsMappingSchema.parse({ groupMappings: [{ group: 'eng', team: 'Engineering', roles: [{ role: 'member' }] }] });
    expect(m).toMatchObject({ subjectClaim: 'sub', requireEmailVerified: true, autoProvision: false });
    expect(() => ClaimsMappingSchema.parse({ groupMappings: [{ group: 'x', roles: [{ role: 'root' }] }] })).toThrow();
    expect(() => ClaimsMappingSchema.parse({ bogus: 1 })).toThrow();
    expect(() => SessionPolicySchema.parse({ maxAgeSec: 600, idleTimeoutSec: 3600 })).toThrow(/idleTimeoutSec/);
    expect(() => PutSsoConfigInput.parse({ enabled: true, issuer: 'http://idp.example.com', clientId: 'c', redirectUris: ['https://c/cb'], claimsMapping: {}, sessionPolicy: {} })).toThrow(/https/);
    expect(() => PutSsoConfigInput.parse({ enabled: true, issuer: 'https://idp.example.com', clientId: 'c', scopes: ['email'], redirectUris: ['https://c/cb'], claimsMapping: {}, sessionPolicy: {} })).toThrow(/openid/);
  });
  it('integration configs per kind; MCP is http-only (never a local command); secrets shape-checked', () => {
    expect(IntegrationConfigSchemas.jira.parse({ baseUrl: 'https://acme.atlassian.net', email: 'bot@acme.com' })).toMatchObject({ authKind: 'basic' });
    expect(() => IntegrationConfigSchemas.jira.parse({ baseUrl: 'https://acme.atlassian.net' })).toThrow(/email/);
    expect(() => IntegrationConfigSchemas.mcp_server.parse({ serverName: 'docs', transport: { kind: 'stdio', command: 'rm' }, url: 'https://mcp.example.com' })).toThrow();
    expect(() => validateSecret('slack_webhook', 'https://evil.example.com/x')).toThrow();
    expect(() => validateSecret('github_app', 'not a pem')).toThrow();
    expect(() => CreateApiTokenInput.parse({ name: 't', scopes: ['member'] })).toThrow(/exactly one/);
  });
  it('mapClaims: groups → teams + roles, domain allow-list, verified e-mail, nested claim paths', () => {
    const m = ClaimsMappingSchema.parse({ groupsClaim: 'realm_access.roles', allowedEmailDomains: ['example.com'], defaultRoles: [{ role: 'viewer' }], groupMappings: [{ group: 'eng', team: 'Engineering', roles: [{ role: 'member' }] }, { group: 'ops', roles: [{ role: 'admin' }] }] });
    const r = mapClaims({ sub: 's1', email: 'Bob@Example.com', email_verified: true, name: 'Bob', realm_access: { roles: ['eng', 'other'] } }, m);
    expect(r).toMatchObject({ subject: 's1', email: 'bob@example.com', displayName: 'Bob', teams: ['Engineering'] });
    expect(r.roles.map((x) => x.role).sort()).toEqual(['member', 'viewer']);
    expect(() => mapClaims({ sub: 's1', email: 'x@evil.com', email_verified: true }, m)).toThrow(/domain/);
    expect(() => mapClaims({ sub: 's1', email: 'bob@example.com', email_verified: false }, m)).toThrow(/not verified/);
    expect(() => mapClaims({ email: 'bob@example.com' }, m)).toThrow(/sub/);
  });
});

describe('OIDC relying party against an in-process fake provider', () => {
  const idp = new FakeOidcProvider();
  beforeAll(async () => { await idp.start(); });
  afterAll(async () => { await idp.stop(); });
  const client = () => new OidcClient(fetch);
  const cfg = () => ({ issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, scopes: ['openid', 'email', 'profile'] });

  async function roundTrip(c: OidcClient, nonce = 'n-123') {
    const d = await c.discover(idp.issuer);
    const { verifier, challenge } = pkcePair();
    const url = c.authorizationUrl(d, cfg(), { redirectUri: 'http://localhost:3000/api/auth/callback', state: 'st-1', nonce, codeChallenge: challenge });
    const { code, state } = await idp.authorize(url);
    expect(state).toBe('st-1');
    const { idToken } = await c.exchangeCode(d, cfg(), { code, redirectUri: 'http://localhost:3000/api/auth/callback', codeVerifier: verifier });
    return c.validateIdToken(d, cfg(), idToken, nonce);
  }

  it('happy path: discovery → authorize (S256) → code exchange (client_secret_basic + verifier) → validated claims', async () => {
    const claims = await roundTrip(client());
    expect(claims).toMatchObject({ sub: 'idp-user-1', email: 'alice@example.com', aud: idp.clientId, iss: idp.issuer, nonce: 'n-123' });
    expect(idp.tokenRequests.at(-1)).toMatchObject({ grant_type: 'authorization_code' });
    expect(idp.tokenRequests.at(-1)!.code_verifier).toBeTruthy();
  });
  it('wrong PKCE verifier is refused by the provider', async () => {
    const c = client(); const d = await c.discover(idp.issuer);
    const { challenge } = pkcePair();
    const { code } = await idp.authorize(c.authorizationUrl(d, cfg(), { redirectUri: 'http://localhost/cb', state: 's', nonce: 'n', codeChallenge: challenge }));
    await expect(c.exchangeCode(d, cfg(), { code, redirectUri: 'http://localhost/cb', codeVerifier: pkcePair().verifier })).rejects.toMatchObject({ code: 'NEED_LOGIN' });
  });
  it.each([
    ['nonce', /nonce mismatch/],
    ['signature', /invalid token signature/],
    ['expired', /token expired/],
    ['aud', /audience mismatch/],
    ['iss', /issuer mismatch/],
    ['none-alg', /unsupported JWT alg none/],
  ] as const)('rejects an ID token with bad %s', async (tamper, re) => {
    idp.tamper = tamper;
    await expect(roundTrip(client())).rejects.toThrow(re);
  });
  it('discovery issuer must equal the configured issuer (mix-up protection)', async () => {
    await expect(client().discover(idp.issuer.replace('127.0.0.1', 'localhost'))).rejects.toThrow(/does not match configured issuer/);
  });
});
