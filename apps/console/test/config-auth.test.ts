import { describe, expect, it } from 'vitest';
import { authConfigError, canApprove, canAudit, canWrite, isSameOrigin, parseRoles, sessionFrom } from '../lib/auth';
import { envError, readEnv } from '../lib/env';
import { describeError, settle } from '../lib/errors';
import { first, firstOf, withParams } from '../lib/params';

describe('dev auth is refused in prod', () => {
  it('auth config error + no session', () => {
    const env = { MSN_CONSOLE_AUTH_MODE: 'dev', MSN_ENV: 'prod', MSN_DEV_TOKEN: 'dev' };
    expect(authConfigError(env)).toMatch(/not allowed/);
    expect(sessionFrom(env, undefined)).toBeNull();
    expect(authConfigError({ MSN_CONSOLE_AUTH_MODE: 'dev', MSN_ENV: 'local' })).toBeNull();
    expect(envError(env)).toMatch(/refused/);
    expect(() => readEnv(env)).toThrow();
  });
  it('typed env defaults and trailing slash trimming', () => {
    const e = readEnv({ MSN_PLATFORM_URL: 'http://p:8080/', MSN_AI_URL: '' });
    expect(e.MSN_PLATFORM_URL).toBe('http://p:8080');
    expect(e.MSN_AI_URL).toBe('http://localhost:8090'); // local default (empty counts as unset)
    expect(readEnv({ MSN_ENV: 'prod', MSN_AI_URL: '' }).MSN_AI_URL).toBeUndefined();
    expect(e.MSN_CONSOLE_AUTH_MODE).toBe('oidc');
    expect(envError({ MSN_PLATFORM_URL: 'not a url' })).toMatch(/MSN_PLATFORM_URL/);
  });
  it('oidc tenant claim and role helpers mirror platform guards', () => {
    const jwt = `h.${Buffer.from(JSON.stringify({ sub: 'ann', msn_tenant: 'acme', roles: ['approver'] })).toString('base64url')}.s`;
    const s = sessionFrom({}, jwt);
    expect(s).toMatchObject({ tenant: 'acme', roles: ['approver'] });
    expect(canWrite(s)).toBe(true);
    expect(canApprove(s)).toBe(true);
    expect(canAudit(s)).toBe(false);
    expect(parseRoles('admin|approver, viewer')).toEqual(['admin', 'approver', 'viewer']);
  });
  it('CSRF: mutations through the proxy must be same-origin', () => {
    expect(isSameOrigin('GET', null, null, 'c:3000')).toBe(true);
    expect(isSameOrigin('POST', null, 'same-origin', 'c:3000')).toBe(true);
    expect(isSameOrigin('POST', null, 'cross-site', 'c:3000')).toBe(false);
    expect(isSameOrigin('POST', 'http://c:3000', null, 'c:3000')).toBe(true);
    expect(isSameOrigin('POST', 'http://evil', null, 'c:3000')).toBe(false);
    expect(isSameOrigin('POST', null, null, 'c:3000')).toBe(false);
  });
});

describe('errors and params', () => {
  it('maps tRPC error shapes and network failures', () => {
    expect(describeError({ message: 'nope', data: { code: 'FORBIDDEN', httpStatus: 403, msnCode: 'PERMISSION_DENIED' } })).toMatchObject({ title: 'Not allowed', code: 'FORBIDDEN', msnCode: 'PERMISSION_DENIED', retryable: false, status: 403 });
    const n = describeError(new TypeError('fetch failed'));
    expect(n.code).toBe('NETWORK');
    expect(n.retryable).toBe(true);
  });
  it('labels console bugs as console errors, not platform errors', () => {
    const bug = describeError(new TypeError("Cannot destructure property 'result' of '(intermediate value)' as it is undefined."));
    expect(bug).toMatchObject({ code: 'CLIENT_ERROR', title: 'Console error' });
    expect(bug.message).toMatch(/Reload the page/);
    expect(describeError(new Error('AI service said no')).code).toBe('INTERNAL_SERVER_ERROR'); // service errors keep their label
  });
  it('settle never throws', async () => {
    expect(await settle(Promise.resolve(1))).toEqual({ ok: true, data: 1 });
    const r = await settle(Promise.reject(new Error('boom')));
    expect(r.ok).toBe(false);
  });
  it('search params helpers', () => {
    expect(first(['a', 'b'])).toBe('a');
    expect(first('')).toBeUndefined();
    expect(firstOf('T2', ['T1', 'T2'] as const)).toBe('T2');
    expect(firstOf('T9', ['T1', 'T2'] as const)).toBeUndefined();
    expect(withParams({ status: 'open', kind: 'approval' }, { kind: undefined, cursor: 'c1' })).toBe('?status=open&cursor=c1');
  });
});
