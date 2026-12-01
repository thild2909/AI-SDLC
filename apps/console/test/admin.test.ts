import { describe, expect, it } from 'vitest';
import {
  actionLabel, bindingLabel, buildSsoInput, DEFAULT_CLAIMS_MAPPING, groupByDay, healthTone, INTEGRATION_INFO, INTEGRATION_KINDS, invitationLink, parseAdminTab,
  parseJsonObject, parseList, safeReturnTo, tokenTone, userStatusTone, type SsoFormValues,
} from '../lib/admin';
import { callbackUri, cookieBase, sessionMaxAge } from '../lib/admin-flows';
import { devLoginAllowed, isOpaqueCredential, isPublicPath } from '../lib/auth';
import { NAV } from '../lib/nav';

const sso = (over: Partial<SsoFormValues> = {}): SsoFormValues => ({
  enabled: true, issuer: ' https://idp.example.com/realms/acme ', clientId: 'console', clientSecret: '', clearSecret: false, scopes: 'openid email, profile',
  redirectUris: 'https://console.example.com/api/auth/callback\nhttps://console2.example.com/api/auth/callback', claimsMapping: JSON.stringify(DEFAULT_CLAIMS_MAPPING), maxAgeMin: '720', idleMin: '60', ...over,
});

describe('admin tabs and labels', () => {
  it('parses tabs with a safe default', () => {
    expect(parseAdminTab('sso')).toBe('sso');
    expect(parseAdminTab('bogus')).toBe('users');
    expect(parseAdminTab(undefined)).toBe('users');
  });
  it('tones never show success for unknown / missing states', () => {
    expect(userStatusTone('active')).toBe('ok');
    expect(userStatusTone('invited')).toBe('warn');
    expect(healthTone('healthy')).toBe('ok');
    expect(healthTone('unknown')).toBe('warn');
    expect(healthTone('unhealthy')).toBe('bad');
    expect(tokenTone('expired')).toBe('bad');
    expect(tokenTone('revoked')).toBe('muted');
  });
  it('binding / action labels, audit grouping by day', () => {
    expect(bindingLabel({ role: 'lead', projectId: null })).toBe('lead');
    expect(bindingLabel({ role: 'approver', projectId: 'shop' })).toBe('approver @ shop');
    expect(actionLabel('user_invited')).toBe('User invited');
    const g = groupByDay([{ at: '2026-12-01T10:00:00Z' }, { at: '2026-12-01T09:00:00Z' }, { at: '2026-11-30T23:00:00Z' }]);
    expect(g.map((x) => [x.day, x.items.length])).toEqual([['2026-12-01', 2], ['2026-11-30', 1]]);
  });
  it('the admin module is no longer a preview in the navigation', () => {
    const link = NAV.flatMap((g) => g.links).find((l) => l.href === '/admin');
    expect(link?.status).toBeUndefined();
  });
});

describe('forms', () => {
  it('parseJsonObject / parseList', () => {
    expect(parseJsonObject('')).toEqual({ ok: true, value: {} });
    expect(parseJsonObject('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseJsonObject('[1]')).toMatchObject({ ok: false });
    expect(parseJsonObject('{nope')).toMatchObject({ ok: false });
    expect(parseList('a, b\nc  d')).toEqual(['a', 'b', 'c', 'd']);
  });
  it('buildSsoInput: trims, splits lists, converts minutes, keeps the secret write-only', () => {
    const i = buildSsoInput(sso(), 3);
    expect(i).toMatchObject({ issuer: 'https://idp.example.com/realms/acme', scopes: ['openid', 'email', 'profile'], sessionPolicy: { maxAgeSec: 43_200, idleTimeoutSec: 3600 }, expectedVersion: 3 });
    expect(i.redirectUris).toHaveLength(2);
    expect('clientSecret' in i).toBe(false); // empty field = keep the stored secret
    expect(buildSsoInput(sso({ clientSecret: 's3cret' }), 1)).toMatchObject({ clientSecret: 's3cret' });
    expect(buildSsoInput(sso({ clientSecret: 'ignored', clearSecret: true }), 1)).toMatchObject({ clientSecret: null });
  });
  it('buildSsoInput: rejects bad mapping JSON and idle > max age', () => {
    expect(() => buildSsoInput(sso({ claimsMapping: '{oops' }), 1)).toThrow(/Claims mapping/);
    expect(() => buildSsoInput(sso({ idleMin: '900', maxAgeMin: '60' }), 1)).toThrow(/Idle timeout/);
    expect(() => buildSsoInput(sso({ maxAgeMin: 'x' }), 1)).toThrow(/positive/);
  });
  it('every integration kind has UI info; templates hold no secret fields', () => {
    for (const k of INTEGRATION_KINDS) {
      expect(INTEGRATION_INFO[k].label).toBeTruthy();
      expect(Object.keys(INTEGRATION_INFO[k].configTemplate).join(',')).not.toMatch(/secret|token|password|key/i);
    }
    expect(INTEGRATION_INFO.github_actions.secretLabel).toBeNull();
  });
});

describe('sign-in helpers', () => {
  it('auth routes are public (no session yet); other API routes are not', () => {
    expect(isPublicPath('/api/auth/callback')).toBe(true);
    expect(isPublicPath('/login/invite')).toBe(true);
    expect(isPublicPath('/api/admin/sso-test')).toBe(false);
    expect(isPublicPath('/api/authz')).toBe(false);
  });
  it('dev-token sign-in only in local/dev/test', () => {
    expect(devLoginAllowed({ MSN_ENV: 'local' })).toBe(true);
    expect(devLoginAllowed({ MSN_ENV: 'test' })).toBe(true);
    expect(devLoginAllowed({ MSN_ENV: 'staging' })).toBe(false);
    expect(devLoginAllowed({ MSN_ENV: 'prod' })).toBe(false);
    expect(devLoginAllowed({ NODE_ENV: 'production' })).toBe(false);
    expect(devLoginAllowed({ NODE_ENV: 'development' })).toBe(true);
  });
  it('recognises opaque platform credentials (sessions / API tokens), not JWTs or dev tokens', () => {
    const tok = `msnses.${Buffer.from('acme').toString('base64url')}.ses_01jabcdefghjkmnpqrstvwxyz0.${'a'.repeat(43)}`;
    expect(isOpaqueCredential(tok)).toBe(true);
    expect(isOpaqueCredential('dev-acme')).toBe(false);
    expect(isOpaqueCredential('h.p.s')).toBe(false);
    expect(isOpaqueCredential(undefined)).toBe(false);
  });
  it('open-redirect guard on return paths', () => {
    expect(safeReturnTo('/work?x=1')).toBe('/work?x=1');
    expect(safeReturnTo('//evil.example.com')).toBe('/');
    expect(safeReturnTo('https://evil.example.com')).toBe('/');
    expect(safeReturnTo('/\\evil')).toBe('/');
    expect(safeReturnTo(null, '/admin')).toBe('/admin');
  });
  it('invitation link, callback URI, cookie flags and session max-age', () => {
    expect(invitationLink('https://c.example.com/', 'msninv.a.b.c')).toBe('https://c.example.com/login/invite?token=msninv.a.b.c');
    expect(callbackUri('http://localhost:3000/api/auth/sso/start')).toBe('http://localhost:3000/api/auth/callback');
    expect(cookieBase('http://localhost:3000/x')).toMatchObject({ httpOnly: true, sameSite: 'lax', secure: false });
    expect(cookieBase('https://console.example.com/x').secure).toBe(true);
    expect(sessionMaxAge('2026-12-01T01:00:00Z', Date.parse('2026-12-01T00:00:00Z'))).toBe(3600);
    expect(sessionMaxAge('2026-11-30T00:00:00Z', Date.parse('2026-12-01T00:00:00Z'))).toBe(0);
    expect(sessionMaxAge(null)).toBeUndefined();
  });
});
