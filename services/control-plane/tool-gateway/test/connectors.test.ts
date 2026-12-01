import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpClient, statusToCode } from '../src/connectors/http.js';
import { adfText, toAdf } from '../src/connectors/jira.js';
import { HttpPlaywrightRunner } from '../src/connectors/playwright.js';
import { htmlToText } from '../src/connectors/web-fetch.js';
import type { EgressChecker } from '../src/core/ports.js';
import type { Runtime } from '../src/runtime.js';
import { json, mockFetch } from '../src/testing/fakes.js';
import { runtime } from './helpers.js';

const ctx = { tenantId: 't1', taskId: 'task-1' };
const JIRA = { MSN_JIRA_BASE_URL: 'https://acme.atlassian.test', MSN_JIRA_EMAIL: 'bot@acme.test', MSN_JIRA_API_TOKEN: 'jira-token-1234567890' };

let rt: Runtime | undefined;
afterEach(async () => { await rt?.close(); rt = undefined; });

describe('HTTP status mapping', () => {
  it('maps statuses for APIs and web pages', () => {
    expect([401, 403, 404, 409, 422, 429, 502, 503, 504, 500].map((s) => statusToCode(s))).toEqual(
      ['PERMISSION_DENIED', 'PERMISSION_DENIED', 'NOT_FOUND', 'CONFLICT', 'BAD_INPUT', 'RATE_LIMITED', 'UPSTREAM_TRANSIENT', 'UPSTREAM_TRANSIENT', 'TIMEOUT', 'UPSTREAM_BROKEN']);
    expect(statusToCode(401, { apiSemantics: false })).toBe('NEED_LOGIN');
    expect(statusToCode(403, { apiSemantics: false })).toBe('PLATFORM_BLOCKED');
  });
  it('network errors are transient; egress checker failure is fail-closed', async () => {
    const http = new HttpClient({ fetch: async () => { throw new TypeError('fetch failed'); } });
    await expect(http.request('https://x.test/a')).rejects.toMatchObject({ code: 'UPSTREAM_TRANSIENT' });
    const broken = new HttpClient({ fetch: async () => json({}), egress: { check: async () => { throw new Error('guard down'); } }, resolve: async () => [] });
    await expect(broken.request('https://x.test/a')).rejects.toMatchObject({ code: 'POLICY_DENY' });
  });
});

describe('Jira connector', () => {
  it('gets, searches, comments and transitions issues with basic auth', async () => {
    const m = mockFetch([
      { method: 'GET', url: /\/rest\/api\/3\/issue\/MSN-12\?fields=/, respond: () => json({ id: '1', key: 'MSN-12', fields: { summary: 'Login bug', status: { name: 'To Do' }, issuetype: { name: 'Bug' }, labels: ['auth'], description: toAdf('Steps:\nclick login') } }) },
      { method: 'POST', url: /\/rest\/api\/3\/search\/jql$/, respond: () => json({ issues: [{ id: '1', key: 'MSN-12', fields: { summary: 'Login bug', status: { name: 'To Do' } } }] }) },
      { method: 'POST', url: /\/issue\/MSN-12\/comment$/, respond: () => json({ id: '100', self: 'https://acme/c/100' }, 201) },
      { method: 'GET', url: /\/issue\/MSN-12\/transitions$/, respond: () => json({ transitions: [{ id: '21', name: 'Start Progress', to: { name: 'In Progress' } }, { id: '31', name: 'Done', to: { name: 'Done' } }] }) },
      { method: 'POST', url: /\/issue\/MSN-12\/transitions$/, respond: () => new Response(null, { status: 204 }) },
    ]);
    rt = await runtime(JIRA, { fetch: m.fetch });
    const gw = rt.gateway;
    const get = await gw.invoke('issue.get', { key: 'MSN-12' }, ctx);
    expect(get).toMatchObject({ ok: true, backend: 'jira', trust: 'untrusted', items: [{ key: 'MSN-12', summary: 'Login bug', status: 'To Do', type: 'Bug', description: 'Steps:\nclick login' }] });
    expect(m.calls[0]!.headers.get('authorization')).toBe(`Basic ${Buffer.from('bot@acme.test:jira-token-1234567890').toString('base64')}`);
    const search = await gw.invoke('issue.search', { jql: 'project = MSN', limit: 5 }, ctx);
    expect(search).toMatchObject({ ok: true, autoEnabledToolsets: ['tracker'], items: [{ key: 'MSN-12' }] });
    expect(JSON.parse(m.calls[1]!.body!)).toMatchObject({ jql: 'project = MSN', maxResults: 5 });
    const c = await gw.invoke('issue.comment', { key: 'MSN-12', body: 'Fixed in PR #7' }, { ...ctx, idempotencyKey: 'k-comment', fencingToken: 1 });
    expect(c.items).toEqual([{ key: 'MSN-12', comment_id: '100', url: 'https://acme/c/100' }]);
    expect(JSON.parse(m.calls[2]!.body!).body.type).toBe('doc');
    const t = await gw.invoke('issue.transition', { key: 'MSN-12', transition: 'in progress' }, { ...ctx, idempotencyKey: 'k-tr', fencingToken: 1 });
    expect(t.items).toEqual([{ key: 'MSN-12', transition_id: '21', transition: 'Start Progress', to: 'In Progress' }]);
    expect(JSON.parse(m.calls.at(-1)!.body!)).toEqual({ transition: { id: '21' } });
    const bad = await gw.invoke('issue.transition', { key: 'MSN-12', transition: 'Teleport' }, { ...ctx, idempotencyKey: 'k-tr-bad', fencingToken: 1 });
    expect(bad.error).toMatchObject({ code: 'BAD_INPUT' });
    expect(bad.error!.message).toMatch(/available: Start Progress, Done/);
  });
  it('rejected credentials ⇒ NEED_LOGIN (final, needs a human); invalid keys never reach Jira', async () => {
    const m = mockFetch([{ url: /./, respond: () => json({ errorMessages: ['unauthorized'] }, 401) }]);
    rt = await runtime(JIRA, { fetch: m.fetch });
    expect((await rt.gateway.invoke('issue.get', { key: 'MSN-1' }, ctx)).error!.code).toBe('NEED_LOGIN');
    expect((await rt.gateway.invoke('issue.get', { key: 'msn 1; DROP' }, ctx)).error!.code).toBe('BAD_INPUT');
    expect(m.calls).toHaveLength(1);
  });
  it('ADF helpers round-trip text', () => {
    expect(adfText(toAdf('a\nb'))).toBe('a\nb');
  });
});

describe('Web fetch connector', () => {
  const page = (html: string, status = 200, headers: Record<string, string> = {}) => new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });

  it('every URL and redirect hop is egress-checked by the guard; content is extracted and untrusted', async () => {
    const checked: string[] = [];
    const egress: EgressChecker = { check: vi.fn(async ({ url }) => { checked.push(url); return { allowed: true, reason: 'ok' }; }) };
    const m = mockFetch([
      { url: /^https:\/\/docs\.test\/old$/, respond: () => new Response(null, { status: 301, headers: { location: '/new' } }) },
      { url: /^https:\/\/docs\.test\/new$/, respond: () => page('<html><head><title>Guide</title><script>evil()</script></head><body><h1>Install</h1><p>Run <b>pnpm i</b></p></body></html>') },
    ]);
    rt = await runtime({}, { fetch: m.fetch, egress });
    const env = await rt.gateway.invoke('web.fetch', { url: 'https://docs.test/old' }, ctx);
    expect(env).toMatchObject({ ok: true, backend: 'web_fetch', trust: 'untrusted', items: [{ url: 'https://docs.test/new', title: 'Guide' }] });
    expect(String(env.items[0]!['text'])).toContain('Install');
    expect(String(env.items[0]!['text'])).not.toContain('evil()');
    expect(checked).toEqual(['https://docs.test/old', 'https://docs.test/new']);
    expect(env.wrapped).toContain('untrusted DATA');
  });
  it('ADVERSARIAL: a redirect to a non-allowlisted host is denied (POLICY_DENY) and never fetched', async () => {
    const egress: EgressChecker = { check: async ({ url }) => ({ allowed: !url.includes('169.254'), reason: url.includes('169.254') ? 'metadata endpoint' : 'ok' }) };
    const m = mockFetch([{ url: /docs\.test/, respond: () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }) }]);
    rt = await runtime({}, { fetch: m.fetch, egress });
    const env = await rt.gateway.invoke('web.fetch', { url: 'https://docs.test/x' }, ctx);
    expect(env.error).toMatchObject({ code: 'POLICY_DENY' });
    expect(m.calls.map((c) => c.url)).toEqual(['https://docs.test/x']);
  });
  it('login walls and captchas are insufficient content; 401/403 pages map to NEED_LOGIN / PLATFORM_BLOCKED', async () => {
    const m = mockFetch([
      { url: /\/\/wall\.test/, respond: () => page('<html><body>Please sign in to continue</body></html>') },
      { url: /\/\/bot\.test/, respond: () => page('<html><body>Are you a robot? Complete the CAPTCHA</body></html>') },
      { url: /\/\/auth\.test/, respond: () => page('nope', 401) },
      { url: /\/\/blocked\.test/, respond: () => page('nope', 403) },
      { url: /\/\/docs\.test/, respond: () => page('<p>hello world</p>') },
    ]);
    rt = await runtime({}, { fetch: m.fetch });
    const code = async (host: string) => (await rt!.gateway.invoke('web.fetch', { url: `https://${host}.test/page` }, ctx)).error?.code;
    expect(await code('wall')).toBe('NEED_LOGIN');
    expect(await code('bot')).toBe('PLATFORM_BLOCKED');
    expect(await code('auth')).toBe('NEED_LOGIN');
    expect(await code('blocked')).toBe('PLATFORM_BLOCKED');
    expect((await rt.gateway.invoke('web.fetch', { url: 'file:///etc/passwd' }, ctx)).error!.code).toBe('BAD_INPUT');
    // the PLATFORM_BLOCKED cooldown is per host: the blocked host is paused, other hosts are unaffected
    const fp = rt.gateway.backend('web_fetch')!.fingerprint!();
    expect(rt.gateway.breaker.status('web_fetch:bot.test', fp)).toBe('open');
    const before = m.calls.length;
    expect(await code('bot')).toBe('UPSTREAM_BROKEN'); // paused ⇒ no request sent
    expect(m.calls.length).toBe(before);
    expect(await code('docs')).toBeUndefined();
  });
  it('html extraction drops scripts/styles/comments and decodes entities', () => {
    const r = htmlToText('<title> T </title><style>x{}</style><!-- secret comment --><p>a &amp; b</p><br>c');
    expect(r.title).toBe('T');
    expect(r.text).toContain('a & b');
    expect(r.text).toContain('c');
    expect(r.text).not.toMatch(/x\{\}|secret comment/);
  });
});

describe('Playwright runner proxy (browser.qa)', () => {
  it('forwards to the harness sandbox endpoint and returns per-viewport results', async () => {
    const m = mockFetch([{ method: 'POST', url: /^https:\/\/harness\.test\/v1\/browser-qa$/, respond: (r) => {
      const req = JSON.parse(r.body!);
      return json({ results: req.viewports.map((v: number) => ({ viewport: v, passed: v !== 390, failures: v === 390 ? ['menu overlaps'] : [], a11yViolations: 0 })) });
    } }]);
    rt = await runtime({ MSN_HARNESS_SANDBOX_URL: 'https://harness.test' }, { fetch: m.fetch });
    const env = await rt.gateway.invoke('browser.qa', { url: 'https://preview.test/app' }, ctx);
    expect(env).toMatchObject({ ok: true, backend: 'playwright_runner', autoEnabledToolsets: ['browser'], trust: 'untrusted' });
    expect(env.items.map((i) => i['viewport'])).toEqual([390, 768, 1440]);
    expect(JSON.parse(m.calls[0]!.body!)).toMatchObject({ url: 'https://preview.test/app', tenantId: 't1', taskId: 'task-1', a11y: true });
  });
  it('an unattested sandbox is SANDBOX_NOT_ATTESTED (no execution)', async () => {
    const m = mockFetch([{ url: /browser-qa/, respond: () => json({ error: 'attestation missing' }, 412) }]);
    const runner = new HttpPlaywrightRunner('https://harness.test', new HttpClient({ fetch: m.fetch }));
    await expect(runner.run({ url: 'https://x', tenantId: 't', timeoutMs: 1000 }, new AbortController().signal)).rejects.toMatchObject({ code: 'SANDBOX_NOT_ATTESTED' });
  });
  it('without a configured sandbox endpoint the capability has no backend', async () => {
    rt = await runtime({});
    expect((await rt.gateway.invoke('browser.qa', { url: 'https://x.test' }, ctx)).error!.code).toBe('UPSTREAM_BROKEN');
  });
});
