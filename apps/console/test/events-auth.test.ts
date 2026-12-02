import { describe, expect, it } from 'vitest';
import { appendEvents, formatEvent, parseEventData, summarizeEvent } from '../lib/events';
import { buildCsp, decodeJwtClaims, isAdmin, isPublicPath, sessionFrom } from '../lib/auth';

describe('task event formatting', () => {
  it('summarises well-known event types with a tone', () => {
    expect(summarizeEvent('task.state_changed', { from: 'running', to: 'verifying' })).toEqual({ summary: 'running → verifying', tone: 'info' });
    expect(summarizeEvent('policy.decided', { verdict: 'deny', decided_by: 'rule', reason: 'protected path' }).tone).toBe('bad');
    expect(summarizeEvent('verification.gate_evaluated', { gate: 'G3', status: 'passed', proof_level: 'P3' })).toEqual({ summary: 'G3 passed @ P3', tone: 'ok' });
    expect(summarizeEvent('completion.rejected', { reasons: ['TODO added', 'test skipped'] }).summary).toBe('claim rejected: TODO added; test skipped');
    expect(summarizeEvent('custom.thing', { a: 1, b: { x: 1 } }).summary).toBe('a=1 b=…');
  });
  it('formats time/id and clips long untrusted payload text', () => {
    const l = formatEvent({ eventType: 'tool.failed', occurredAt: '2026-12-01T10:11:12Z', payload: { capability: 'x'.repeat(400), errorCode: 'TIMEOUT' } }, 'fb1');
    expect(l.id).toBe('fb1');
    expect(l.time).toBe('10:11:12');
    expect(l.summary.length).toBeLessThanOrEqual(240);
    expect(l.tone).toBe('bad');
  });
  it('parses SSE data safely and de-duplicates by id with a bounded buffer', () => {
    expect(parseEventData('{"eventId":"e1"}')).toEqual({ eventId: 'e1' });
    expect(parseEventData('not json')).toBeNull();
    expect(parseEventData('[1]')).toBeNull();
    const mk = (id: string) => formatEvent({ eventId: id, eventType: 'x' }, id);
    const buf = appendEvents([mk('a')], [mk('a'), mk('b'), mk('c')], 2);
    expect(buf.map((e) => e.id)).toEqual(['b', 'c']);
  });
});

describe('auth helpers', () => {
  const jwt = (payload: object) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`;
  it('dev mode session from env', () => {
    const s = sessionFrom({ MSN_CONSOLE_AUTH_MODE: 'dev', MSN_DEV_TOKEN: 'tok', MSN_DEV_ROLES: 'admin, viewer' }, undefined);
    expect(s).toEqual({ mode: 'dev', token: 'tok', subject: 'dev-user', tenant: null, roles: ['admin', 'viewer'] });
    expect(isAdmin(s)).toBe(true);
  });
  it('oidc mode requires a non-expired session cookie', () => {
    expect(sessionFrom({}, undefined)).toBeNull();
    expect(sessionFrom({}, jwt({ sub: 'u1', roles: ['viewer'], exp: 1 }))).toBeNull();
    const s = sessionFrom({}, jwt({ sub: 'u1', roles: ['viewer'], exp: Date.now() / 1000 + 60 }));
    expect(s).toMatchObject({ mode: 'oidc', subject: 'u1', roles: ['viewer'] });
    expect(isAdmin(s)).toBe(false);
    expect(decodeJwtClaims('garbage')).toBeNull();
  });
  it('public paths and CSP', () => {
    expect(isPublicPath('/api/healthz')).toBe(true);
    expect(isPublicPath('/inbox')).toBe(false);
    const csp = buildCsp('abc');
    expect(csp).toContain("script-src 'self' 'nonce-abc' 'strict-dynamic'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-eval');
    expect(buildCsp('abc', true)).toContain('unsafe-eval');
    expect(buildCsp('abc')).toContain('upgrade-insecure-requests');
    expect(buildCsp('abc', false, false)).not.toContain('upgrade-insecure-requests');
    expect(buildCsp('abc')).toContain("frame-src 'self';");
    expect(buildCsp('abc', false, true, 'preview.example.com')).toContain("frame-src 'self' https://*.preview.example.com;");
    expect(buildCsp('abc', false, true, "x; script-src *")).toContain("frame-src 'self';");
  });
});
