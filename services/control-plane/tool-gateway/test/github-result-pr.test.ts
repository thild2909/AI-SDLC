/**
 * `pr.publish_result` (github.result_pr): the SYSTEM-only lookup-or-create of a work item result pull request, against a
 * FAKE GitHub HTTP server. Agents are refused before any request; the agent tool `github.pr_open` keeps its ownership
 * guard; one PR per head branch (reused on re-publish, 422 race resolved to the existing PR); policy `ask` ⇒
 * APPROVAL_REQUIRED (the platform records that as skipped).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.js';
import { githubEnv, runtime } from './helpers.js';

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('github.result_pr (system result pull request)', () => {
  let http: Server; let base = '';
  const seen: string[] = [];
  let pulls: Any[] = [];
  let reject422 = false;
  let rt: Runtime;
  beforeAll(async () => {
    http = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://x');
      seen.push(`${req.method} ${url.pathname}${url.search}`);
      const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (url.pathname === '/repos/acme/app/installation') return send(200, { id: 42 });
      if (url.pathname === '/app/installations/42/access_tokens' && req.method === 'POST') return send(201, { token: 'ghs_fake', expires_at: '2099-01-01T00:00:00Z' });
      if (req.headers.authorization !== 'token ghs_fake') return send(401, { message: 'Bad credentials' });
      if (url.pathname === '/repos/acme/app' && req.method === 'GET') return send(200, { default_branch: 'trunk' });
      if (url.pathname === '/repos/acme/app/pulls' && req.method === 'GET') {
        const head = url.searchParams.get('head') ?? '';
        return send(200, pulls.filter((p) => `acme:${p.head.ref}` === head && p.state === 'open'));
      }
      if (url.pathname === '/repos/acme/app/pulls' && req.method === 'POST') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          const b = JSON.parse(raw) as Any;
          const pr = { number: 40 + pulls.length, html_url: `https://github.test/acme/app/pull/${40 + pulls.length}`, state: 'open', head: { ref: b.head, sha: 'c'.repeat(40) }, base: { ref: b.base }, title: b.title };
          pulls.push(pr);
          if (reject422) return send(422, { message: 'Validation Failed', errors: [{ message: `A pull request already exists for acme:${b.head}.` }] });
          return send(201, pr);
        });
        return undefined;
      }
      return send(404, { message: `no route ${url.pathname}` });
    });
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()));
    const addr = http.address(); base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    rt = await runtime(githubEnv({ MSN_GITHUB_API_URL: base, MSN_GH_CLI_ENABLED: 'false' }));
  });
  afterAll(async () => { await rt?.close(); await new Promise<void>((r) => http.close(() => r())); });
  beforeEach(() => { pulls = []; reject422 = false; seen.length = 0; });

  const system = { tenantId: 't1', principal: 'system:platform', taskId: 'wi:wi_1' };
  const args = { repo: 'acme/app', head: 'msn/wi-wi_1', title: 'Login', body: 'Result of wi_1' };

  it('opens the PR once against the default branch, then reuses it (idempotent re-publish)', async () => {
    const a = await rt.gateway.invoke('pr.publish_result', args, system);
    expect(a).toMatchObject({ ok: true, toolId: 'github.result_pr', items: [{ number: 40, url: 'https://github.test/acme/app/pull/40', state: 'open', base: 'trunk', created: true }] });
    const b = await rt.gateway.invoke('pr.publish_result', { ...args, title: 'Login (re-planned)' }, system);
    expect(b).toMatchObject({ ok: true, items: [{ number: 40, created: false }] });
    expect(seen.filter((s) => s.startsWith('POST /repos/acme/app/pulls'))).toHaveLength(1);
    expect(pulls).toHaveLength(1);
  });

  it('a concurrent duplicate (422) resolves to the existing PR', async () => {
    reject422 = true;
    const a = await rt.gateway.invoke('pr.publish_result', args, system);
    expect(a).toMatchObject({ ok: true, items: [{ number: 40, created: false }] });
  });

  it('agents (and principal-less callers) are refused before any request; the tool is not in agent catalogs', async () => {
    for (const principal of ['agent:developer:run1', 'human:ann', undefined, 'system:']) {
      const ctx = { tenantId: 't1', taskId: 'task-1', ...(principal !== undefined ? { principal } : {}) };
      const env = await rt.gateway.invoke('pr.publish_result', args, ctx);
      expect(env, String(principal)).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    }
    expect(seen).toHaveLength(0);
    const cat = await rt.gateway.catalogFor('t1', 'task-1', ['system']);
    expect(cat.tools.map((t) => t.toolId)).not.toContain('github.result_pr');
    expect(cat.hiddenToolsets).not.toContain('system');
  });

  it('only msn/ result branches; the agent pr.open still requires an owned branch', async () => {
    const bad = await rt.gateway.invoke('pr.publish_result', { ...args, head: 'main' }, system);
    expect(bad).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
    const agentOpen = await rt.gateway.invoke('pr.open', { repo: 'acme/app', head: 'msn/wi-wi_1', title: 'x' }, { tenantId: 't1', principal: 'agent:developer:run1', taskId: 'task-1', idempotencyKey: 'k1' });
    expect(agentOpen).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    expect(seen).toHaveLength(0);
  });

  it('policy ask ⇒ APPROVAL_REQUIRED (no request)', async () => {
    const askRt = await runtime(githubEnv({ MSN_GITHUB_API_URL: base, MSN_GH_CLI_ENABLED: 'false' }), { policy: { evaluate: async () => ({ verdict: 'ask', reason: 'SE2 needs approval', decisionId: 'pd_ask' }) } });
    try {
      const env = await askRt.gateway.invoke('pr.publish_result', args, system);
      expect(env).toMatchObject({ ok: false, error: { code: 'APPROVAL_REQUIRED' } });
      expect(seen).toHaveLength(0);
    } finally { await askRt.close(); }
  });
});
