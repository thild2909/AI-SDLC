/**
 * Result PR status + merge gate (SDLC stage 5/7, "human approval before merge"): the SYSTEM-only tools
 * `github.pr_reviews` (pr.reviews), `github.pr_checks` (pr.checks) and `github.pr_merge` (pr.merge_result), against a
 * FAKE GitHub HTTP server. Approvals count only on the current head (bots / the author never count), CI aggregates
 * check runs + commit statuses, and the merge refuses (CONFLICT, no PUT) unless approvals + CI are satisfied; an already
 * merged PR is returned idempotently.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Runtime } from '../src/runtime.js';
import { githubEnv, runtime } from './helpers.js';

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);

describe('result PR reviews / checks / merge (system tools)', () => {
  let http: Server; let base = '';
  const seen: string[] = [];
  let pr: Any; let reviews: Any[]; let runs: Any[]; let statuses: Any[]; let mergeStatus = 200; let mergeBody: Any | undefined;
  let rt: Runtime;
  beforeAll(async () => {
    http = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://x');
      seen.push(`${req.method} ${url.pathname}`);
      const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (url.pathname === '/repos/acme/app/installation') return send(200, { id: 42 });
      if (url.pathname === '/app/installations/42/access_tokens' && req.method === 'POST') return send(201, { token: 'ghs_fake', expires_at: '2099-01-01T00:00:00Z' });
      if (req.headers.authorization !== 'token ghs_fake') return send(401, { message: 'Bad credentials' });
      if (url.pathname === '/repos/acme/app/pulls/7' && req.method === 'GET') return send(200, pr);
      if (url.pathname === '/repos/acme/app/pulls/7/reviews') return send(200, url.searchParams.get('page') === '1' ? reviews : []);
      if (url.pathname === `/repos/acme/app/commits/${HEAD}/check-runs`) return send(200, { total_count: runs.length, check_runs: url.searchParams.get('page') === '1' ? runs : [] });
      if (url.pathname === `/repos/acme/app/commits/${HEAD}/status`) return send(200, { state: 'success', statuses });
      if (url.pathname === '/repos/acme/app/pulls/7/merge' && req.method === 'PUT') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          mergeBody = JSON.parse(raw) as Any;
          if (mergeStatus !== 200) return send(mergeStatus, { message: 'Pull Request is not mergeable' });
          pr = { ...pr, state: 'closed', merged: true, merged_at: '2026-12-02T12:00:00Z', merge_commit_sha: MERGE_SHA };
          return send(200, { sha: MERGE_SHA, merged: true, message: 'Pull Request successfully merged' });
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
  beforeEach(() => {
    seen.length = 0; mergeStatus = 200; mergeBody = undefined;
    pr = { number: 7, html_url: 'https://github.test/acme/app/pull/7', state: 'open', merged: false, merged_at: null, merge_commit_sha: null, user: { login: 'msn-app[bot]' },
      head: { sha: HEAD, ref: 'msn/wi-wi_1' }, base: { ref: 'main' }, mergeable: true, mergeable_state: 'clean' };
    reviews = [
      { user: { login: 'ann', type: 'User' }, state: 'CHANGES_REQUESTED', commit_id: OLD },
      { user: { login: 'ann', type: 'User' }, state: 'APPROVED', commit_id: HEAD }, // latest state of ann: approved on head
      { user: { login: 'bob', type: 'User' }, state: 'APPROVED', commit_id: OLD }, // stale: approved an older head
      { user: { login: 'cid', type: 'User' }, state: 'APPROVED', commit_id: HEAD },
      { user: { login: 'cid', type: 'User' }, state: 'COMMENTED', commit_id: HEAD }, // a comment does not reset an approval
      { user: { login: 'ci-bot[bot]', type: 'Bot' }, state: 'APPROVED', commit_id: HEAD },
    ];
    runs = [{ name: 'build', status: 'completed', conclusion: 'success', html_url: 'https://github.test/r/1' }, { name: 'lint', status: 'completed', conclusion: 'skipped' }];
    statuses = [{ context: 'ci/legacy', state: 'success', target_url: 'https://ci.test/1' }];
  });

  const system = { tenantId: 't1', principal: 'system:platform', taskId: 'wi:wi_1' };

  it('pr.reviews: approvals on the current head only; bots, stale approvals and comments do not count', async () => {
    const r = await rt.gateway.invoke('pr.reviews', { repo: 'acme/app', number: 7 }, system);
    expect(r).toMatchObject({ ok: true, toolId: 'github.pr_reviews', items: [{ number: 7, state: 'open', head_sha: HEAD, approvals: ['ann', 'cid'], stale_approvals: ['bob'], changes_requested: [] }] });
  });

  it('pr.checks: aggregates check runs and commit statuses (passed / pending / failed / none)', async () => {
    const ok = await rt.gateway.invoke('pr.checks', { repo: 'acme/app', number: 7 }, system);
    expect(ok).toMatchObject({ ok: true, items: [{ head_sha: HEAD, status: 'passed', total: 3 }] });
    expect((ok.items[0] as Any).checks.map((c: Any) => `${c.name}:${c.state}`)).toEqual(['build:passed', 'ci/legacy:passed', 'lint:skipped']);
    runs.push({ name: 'e2e', status: 'in_progress', conclusion: null });
    expect(await rt.gateway.invoke('pr.checks', { repo: 'acme/app', number: 7 }, system)).toMatchObject({ items: [{ status: 'pending' }] });
    statuses = [{ context: 'ci/legacy', state: 'failure' }];
    expect(await rt.gateway.invoke('pr.checks', { repo: 'acme/app', ref: HEAD }, system)).toMatchObject({ items: [{ status: 'failed' }] });
    runs = []; statuses = [];
    expect(await rt.gateway.invoke('pr.checks', { repo: 'acme/app', ref: HEAD }, system)).toMatchObject({ items: [{ status: 'none', total: 0 }] });
  });

  it('pr.merge_result: squash-merges the approved head once approvals + CI are satisfied, then is idempotent', async () => {
    const a = await rt.gateway.invoke('pr.merge_result', { repo: 'acme/app', number: 7, sha: HEAD, min_approvals: 2 }, system);
    expect(a).toMatchObject({ ok: true, toolId: 'github.pr_merge', items: [{ merged: true, already_merged: false, sha: MERGE_SHA, merged_at: '2026-12-02T12:00:00Z', merge_method: 'squash' }] });
    expect(mergeBody).toEqual({ merge_method: 'squash', sha: HEAD });
    const b = await rt.gateway.invoke('pr.merge_result', { repo: 'acme/app', number: 7, sha: HEAD, min_approvals: 2, merge_method: 'rebase' }, system);
    expect(b).toMatchObject({ ok: true, items: [{ merged: true, already_merged: true, sha: MERGE_SHA }] });
    expect(seen.filter((s) => s.startsWith('PUT'))).toHaveLength(1);
  });

  it('refuses without a PUT: too few approvals, changes requested, CI failing / pending, head moved, not a result branch', async () => {
    const refused = async (args: Any, code = 'CONFLICT', msg?: RegExp) => {
      const r = await rt.gateway.invoke('pr.merge_result', { repo: 'acme/app', number: 7, ...args }, system);
      expect(r).toMatchObject({ ok: false, error: { code } });
      if (msg) expect((r as Any).error.message).toMatch(msg);
    };
    await refused({ sha: HEAD, min_approvals: 3 }, 'CONFLICT', /2\/3 approval/);
    reviews.push({ user: { login: 'dan', type: 'User' }, state: 'CHANGES_REQUESTED', commit_id: HEAD });
    await refused({ sha: HEAD, min_approvals: 1 }, 'CONFLICT', /changes requested by dan/);
    reviews.pop();
    runs.push({ name: 'e2e', status: 'completed', conclusion: 'failure' });
    await refused({ sha: HEAD, min_approvals: 1 }, 'CONFLICT', /CI failed/);
    runs[runs.length - 1] = { name: 'e2e', status: 'queued', conclusion: null };
    await refused({ sha: HEAD, min_approvals: 1 }, 'CONFLICT', /CI pending/);
    runs.pop();
    await refused({ sha: OLD, min_approvals: 1 }, 'CONFLICT', /moved/);
    pr = { ...pr, head: { ...pr.head, ref: 'feature/x' } };
    await refused({ sha: HEAD }, 'PERMISSION_DENIED', /not a result branch/);
    expect(seen.filter((s) => s.startsWith('PUT'))).toHaveLength(0);
  });

  it('a GitHub merge conflict (405) is a CONFLICT', async () => {
    mergeStatus = 405;
    const r = await rt.gateway.invoke('pr.merge_result', { repo: 'acme/app', number: 7, sha: HEAD }, system);
    expect(r).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
  });

  it('agents are refused and none of the tools is listed in agent catalogs', async () => {
    for (const cap of ['pr.reviews', 'pr.checks', 'pr.merge_result']) {
      const env = await rt.gateway.invoke(cap, { repo: 'acme/app', number: 7 }, { tenantId: 't1', taskId: 'task-1', principal: 'agent:developer:run1' });
      expect(env, cap).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
    }
    expect(seen).toHaveLength(0);
    const cat = await rt.gateway.catalogFor('t1', 'task-1', ['system']);
    for (const id of ['github.pr_reviews', 'github.pr_checks', 'github.pr_merge']) expect(cat.tools.map((t) => t.toolId)).not.toContain(id);
  });
});
