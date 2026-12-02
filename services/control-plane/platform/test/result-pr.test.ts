/**
 * SDLC stage 5 result pull request (reviews/result-pr.ts): GitHub remote parsing, the gateway call as `system:platform`
 * (capability pr.publish_result, task_id wi:<id>), skip semantics (never throws), the late binding and the gRPC
 * WorkService.OpenResultPullRequest handler.
 */
import * as grpc from '@grpc/grpc-js';
import { describe, expect, it } from 'vitest';
import { PlatformGrpcServer, type GrpcDeps } from '../src/grpc/server.js';
import type { PullRequestSource, ToolInvocation } from '../src/reviews/clients.js';
import { ResultPullRequests, githubRepoOf, mergeSkipped, openResultPullRequest, pullRequestRefOf } from '../src/reviews/result-pr.js';
import { mergePr, readPrChecks, readPrReviews } from '../src/reviews/result-merge.js';
import { ciEvidence, decodeCi, decodeMerge, decodePrReview, factsDigest, mergeEvidence, prReviewEvidence, resultPrEvidence } from '../src/evidence/pr-evidence.js';
import type { StoredEvidence } from '../src/evidence/core.js';

type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function fakePrs(answer: (args: Any) => ToolInvocation | Promise<ToolInvocation>) {
  const calls: Any[] = [];
  const prs: PullRequestSource = { invoke: async (scope, capability, args, opts) => { calls.push({ scope, capability, args, opts }); return answer(args); } };
  return { prs, calls };
}
const input = { workItemId: 'wi_1', remote: 'https://github.com/acme/app.git', branch: 'msn/wi-wi_1', baseBranch: 'main', headCommit: 'a'.repeat(40), title: 'Login' };

describe('githubRepoOf', () => {
  it.each([
    ['https://github.com/acme/app.git', 'acme/app'], ['https://github.com/acme/app', 'acme/app'], ['git@github.com:acme/app.git', 'acme/app'],
    ['ssh://git@github.com/acme/app.git', 'acme/app'], ['https://github.acme.corp/team/svc.git', 'team/svc'],
    ['https://gitlab.com/acme/app.git', undefined], ['/srv/repos/app', undefined], ['C:\\repos\\app', undefined], ['https://github.com/acme', undefined],
  ])('%s → %s', (remote, want) => { expect(githubRepoOf(remote)).toBe(want); });
});

describe('openResultPullRequest', () => {
  it('opens through the gateway as system:platform and returns the PR', async () => {
    const { prs, calls } = fakePrs(() => ({ ok: true, items: [{ number: 12, url: 'https://github.com/acme/app/pull/12', state: 'open', created: true }] }));
    const r = await openResultPullRequest(prs, { tenantId: 't1', projectId: 'p1' }, input);
    expect(r).toEqual({ opened: true, number: 12, url: 'https://github.com/acme/app/pull/12', state: 'open', repo: 'acme/app', created: true, skippedReason: '' });
    expect(calls).toEqual([{ scope: { tenantId: 't1', projectId: 'p1', principal: 'system:platform' }, capability: 'pr.publish_result',
      args: expect.objectContaining({ repo: 'acme/app', head: 'msn/wi-wi_1', base: 'main', title: 'Login' }), opts: { taskId: 'wi:wi_1' } }]);
  });

  it('skips (never throws): approval required, gateway down, non-GitHub remote, nothing pushed, no client', async () => {
    const ask = fakePrs(() => ({ ok: false, items: [], errorCode: 'APPROVAL_REQUIRED', errorMessage: 'approval required: SE2' }));
    expect(await openResultPullRequest(ask.prs, { tenantId: 't1' }, input)).toMatchObject({ opened: false, skippedReason: expect.stringContaining('APPROVAL_REQUIRED') });
    const down = fakePrs(() => { throw new Error('UNAVAILABLE'); });
    expect(await openResultPullRequest(down.prs, { tenantId: 't1' }, input)).toMatchObject({ opened: false, skippedReason: expect.stringContaining('unreachable') });
    const none = fakePrs(() => ({ ok: true, items: [] }));
    expect(await openResultPullRequest(none.prs, { tenantId: 't1' }, { ...input, remote: 'https://gitlab.com/a/b.git' })).toMatchObject({ opened: false, skippedReason: expect.stringContaining('not a GitHub') });
    expect(await openResultPullRequest(none.prs, { tenantId: 't1' }, { ...input, branch: '' })).toMatchObject({ opened: false });
    expect(none.calls).toHaveLength(0);
    expect(await openResultPullRequest(undefined, { tenantId: 't1' }, input)).toMatchObject({ opened: false, skippedReason: expect.stringContaining('not configured') });
  });

  it('late binding: unbound ⇒ skipped; bound ⇒ delegates', async () => {
    const reg = new ResultPullRequests();
    expect(await reg.open('t1', input)).toMatchObject({ opened: false, skippedReason: expect.stringContaining('not wired') });
    reg.bind(async (_t, i) => ({ opened: true, number: 3, url: `u/${i.workItemId}`, state: 'open', repo: 'a/b', created: false, skippedReason: '' }));
    expect(await reg.open('t1', input)).toMatchObject({ opened: true, url: 'u/wi_1' });
  });
});

describe('gRPC WorkService.OpenResultPullRequest', () => {
  const call = (deps: Partial<GrpcDeps>, request: Any) => new Promise<{ err: unknown; res: Any }>((resolve) => {
    const h = new PlatformGrpcServer(deps as GrpcDeps, '').handlers().work.OpenResultPullRequest as unknown as grpc.handleUnaryCall<Any, Any>;
    h({ request, metadata: new grpc.Metadata() } as unknown as grpc.ServerUnaryCall<Any, Any>, (err, res) => resolve({ err, res: res as Any }));
  });

  it('maps the request onto the result PR service and answers its outcome', async () => {
    const seen: Any[] = [];
    const deps = { resultPullRequests: { open: async (tenantId: string, i: Any) => { seen.push({ tenantId, ...i }); return { opened: true, number: 5, url: 'https://github.com/a/b/pull/5', state: 'open', repo: 'a/b', created: true, skippedReason: '' }; } } };
    const { err, res } = await call(deps, { scope: { tenantId: 't1', principal: 'orchestrator' }, workItemId: 'wi_1', remote: 'git@github.com:a/b.git', branch: 'msn/wi-wi_1', baseBranch: '', headCommit: 'abc', title: 'T', body: '' });
    expect(err).toBeNull();
    expect(res).toMatchObject({ opened: true, number: 5 });
    expect(seen).toEqual([{ tenantId: 't1', workItemId: 'wi_1', remote: 'git@github.com:a/b.git', branch: 'msn/wi-wi_1', headCommit: 'abc', title: 'T' }]);
  });

  it('not wired ⇒ skipped; missing work item ⇒ INVALID_ARGUMENT', async () => {
    expect((await call({}, { scope: { tenantId: 't1' }, workItemId: 'wi_1', branch: 'msn/wi-wi_1' })).res).toMatchObject({ opened: false, skippedReason: expect.any(String) });
    const bad = await call({}, { scope: { tenantId: 't1' }, workItemId: '' });
    expect((bad.err as { code?: number }).code).toBe(grpc.status.INVALID_ARGUMENT);
  });
});

describe('result PR evidence codec (pr-evidence.ts)', () => {
  const base = { tenantId: 't1', projectId: 'p1', workItemId: 'wi_1', fetchedAt: '2026-12-02T10:00:00Z' };
  const pr = { repo: 'acme/app', number: 7, url: 'https://github.com/acme/app/pull/7' };
  const stored = (input: Any, id: string) => ({ ...(input as Any), evidenceId: id, evidenceVersion: 1, createdAt: base.fetchedAt, lineageKey: 'ln' }) as StoredEvidence;

  it('round-trips reviews / CI / merge through links; lineage params stay constant; digest ignores the fetch time', () => {
    const rv = prReviewEvidence(base, { ...pr, state: 'open', headSha: 'a'.repeat(40), approvals: ['ann', 'user:b:c'], staleApprovals: ['old'], changesRequested: [], requiredApprovals: 2 });
    expect(rv).toMatchObject({ method: 'pr_review', result: 'passed', subject: { kind: 'work_item', id: 'wi_1' }, params: { check_scope: 'work_item', work_item_id: 'wi_1', pull_request: 'acme/app#7' } });
    expect(decodePrReview(stored(rv, 'ev1'))).toMatchObject({ ...pr, approvals: ['ann', 'user:b:c'], staleApprovals: ['old'], requiredApprovals: 2, evidenceId: 'ev1', fetchedAt: base.fetchedAt });
    const later = prReviewEvidence({ ...base, fetchedAt: '2026-12-02T11:00:00Z' }, { ...pr, state: 'open', headSha: 'a'.repeat(40), approvals: ['ann', 'user:b:c'], staleApprovals: ['old'], changesRequested: [], requiredApprovals: 2 });
    expect(factsDigest(later.links ?? [])).toBe(factsDigest(rv.links ?? []));
    const c = ciEvidence(base, { ...pr, headSha: 'a'.repeat(40), status: 'pending', checks: [{ name: 'e2e: chrome', state: 'pending', url: 'https://ci/1?a=b' }, { name: 'lint', state: 'passed' }] });
    expect(c.result).toBe('blocked');
    expect(decodeCi(stored(c, 'ev2'))).toMatchObject({ status: 'pending', checks: [{ name: 'e2e: chrome', state: 'pending', url: 'https://ci/1?a=b' }, { name: 'lint', state: 'passed' }] });
    expect(ciEvidence(base, { ...pr, headSha: '', status: 'none', checks: [], error: 'UNAVAILABLE: x' }).result).toBe('not_run');
    const m = mergeEvidence(base, { ...pr, sha: 'm1', at: '2026-12-02T12:00:00Z', method: 'squash', alreadyMerged: true });
    expect(decodeMerge(stored(m, 'ev3'))).toMatchObject({ sha: 'm1', at: '2026-12-02T12:00:00Z', method: 'squash', alreadyMerged: true });
    expect(resultPrEvidence([stored(rv, 'ev1'), stored(c, 'ev2')])).toMatchObject({ review: { evidenceId: 'ev1' }, ci: { evidenceId: 'ev2' } });
    expect(resultPrEvidence([])).toBeUndefined();
  });

  it('pullRequestRefOf parses GitHub / GHE PR URLs only', () => {
    expect(pullRequestRefOf('https://github.com/acme/app/pull/21')).toEqual({ repo: 'acme/app', number: 21, url: 'https://github.com/acme/app/pull/21' });
    expect(pullRequestRefOf('https://github.acme.corp/team/svc/pull/3/')).toMatchObject({ repo: 'team/svc', number: 3 });
    expect(pullRequestRefOf('https://github.com/acme/app/issues/21')).toBeUndefined();
    expect(pullRequestRefOf(null)).toBeUndefined();
  });
});

describe('result PR gateway helpers (result-merge.ts)', () => {
  const pr = { repo: 'acme/app', number: 7, url: 'u' };
  it('reads reviews and checks as system:platform; errors come back in-band (never throws)', async () => {
    const { prs, calls } = fakePrs((args) => (args.number === 7 && calls.length === 1
      ? { ok: true, items: [{ state: 'open', head_sha: 'h', approvals: ['ann'], stale_approvals: [], changes_requested: ['bob'] }] }
      : { ok: true, items: [{ head_sha: 'h', status: 'failed', checks: [{ name: 'build', state: 'failed', url: 'x' }, { name: 'odd', state: 'weird' }] }] }));
    expect(await readPrReviews(prs, { tenantId: 't1', projectId: 'p1' }, pr, 'wi_1')).toMatchObject({ state: 'open', headSha: 'h', approvals: ['ann'], changesRequested: ['bob'] });
    expect(await readPrChecks(prs, { tenantId: 't1' }, pr, 'wi_1')).toEqual({ headSha: 'h', status: 'failed', checks: [{ name: 'build', state: 'failed', url: 'x' }, { name: 'odd', state: 'pending' }] });
    expect(calls.map((c) => [c.capability, c.scope.principal, c.opts.taskId])).toEqual([['pr.reviews', 'system:platform', 'wi:wi_1'], ['pr.checks', 'system:platform', 'wi:wi_1']]);
    const down = fakePrs(() => { throw new Error('UNAVAILABLE'); });
    expect((await readPrReviews(down.prs, { tenantId: 't1' }, pr, 'wi_1')).error).toContain('unreachable');
    expect((await readPrChecks(down.prs, { tenantId: 't1' }, pr, 'wi_1')).error).toContain('unreachable');
  });
  it('merge: merged / refused (CONFLICT) / policy ask', async () => {
    const ok = fakePrs(() => ({ ok: true, items: [{ merged: true, already_merged: false, sha: 'm', merged_at: 't', merge_method: 'squash' }] }));
    expect(await mergePr(ok.prs, { tenantId: 't1' }, pr, 'wi_1', { sha: 'h', method: 'squash', minApprovals: 2 })).toEqual({ ok: true, alreadyMerged: false, sha: 'm', mergedAt: 't', method: 'squash' });
    expect(ok.calls[0]).toMatchObject({ capability: 'pr.merge_result', args: { repo: 'acme/app', number: 7, sha: 'h', merge_method: 'squash', min_approvals: 2 } });
    const conflict = fakePrs(() => ({ ok: false, items: [], errorCode: 'CONFLICT', errorMessage: 'merge refused: CI failed' }));
    expect(await mergePr(conflict.prs, { tenantId: 't1' }, pr, 'wi_1', { method: 'squash', minApprovals: 0 })).toMatchObject({ ok: false, code: 'CONFLICT', reason: expect.stringContaining('CI failed') });
    const ask = fakePrs(() => ({ ok: false, items: [], errorCode: 'APPROVAL_REQUIRED', errorMessage: 'SE2' }));
    expect(await mergePr(ask.prs, { tenantId: 't1' }, pr, 'wi_1', { method: 'squash', minApprovals: 0 })).toMatchObject({ ok: false, code: 'APPROVAL_REQUIRED' });
  });
});

describe('gRPC WorkService.MergeResultPullRequest + GQ refresh', () => {
  const handler = (deps: Partial<GrpcDeps>, svc: 'work' | 'evidence', name: string) => (request: Any) => new Promise<{ err: unknown; res: Any }>((resolve) => {
    const h = (new PlatformGrpcServer(deps as GrpcDeps, '').handlers() as Any)[svc][name] as grpc.handleUnaryCall<Any, Any>;
    h({ request, metadata: new grpc.Metadata() } as unknown as grpc.ServerUnaryCall<Any, Any>, (err, res) => resolve({ err, res: res as Any }));
  });

  it('maps the request onto the merge service (tier from proto), not wired ⇒ skipped', async () => {
    const seen: Any[] = [];
    const deps = { resultPullRequests: { open: async () => ({}) as Any, merge: async (tenantId: string, i: Any) => { seen.push({ tenantId, ...i }); return { ...mergeSkipped('x'), skipped: false, merged: true, sha: 'm' }; } } } as unknown as Partial<GrpcDeps>;
    const { err, res } = await handler(deps, 'work', 'MergeResultPullRequest')({ scope: { tenantId: 't1' }, workItemId: 'wi_1', repo: 'acme/app', number: 7, headCommit: 'h', mergeMethod: 'rebase', tier: 'RISK_TIER_T2' });
    expect(err).toBeNull();
    expect(res).toMatchObject({ merged: true, sha: 'm' });
    expect(seen).toEqual([{ tenantId: 't1', workItemId: 'wi_1', repo: 'acme/app', number: 7, headCommit: 'h', mergeMethod: 'rebase', tier: 'T2' }]);
    expect((await handler({}, 'work', 'MergeResultPullRequest')({ scope: { tenantId: 't1' }, workItemId: 'wi_1', number: 7 })).res).toMatchObject({ merged: false, skipped: true, number: 7 });
    expect(((await handler({}, 'work', 'MergeResultPullRequest')({ scope: { tenantId: 't1' }, workItemId: '' })).err as Any).code).toBe(grpc.status.INVALID_ARGUMENT);
  });

  it('EvaluateGates refreshes the result PR (reviews + CI) before GQ of a work item, not for task gates', async () => {
    const refreshed: string[] = [];
    const evaluated: Any[] = [];
    const deps = {
      resultPullRequests: { open: async () => ({}) as Any, refresh: async (_t: string, wi: string) => { refreshed.push(wi); } },
      evidence: { evaluateGates: async (_t: string, scope: Any, opts: Any) => { evaluated.push({ scope, opts, refreshedBefore: [...refreshed] }); return { gates: [], allPassed: true, summaryHash: 'h', summary: { requiredGates: [], results: [] } }; } },
    } as unknown as Partial<GrpcDeps>;
    const call = handler(deps, 'evidence', 'EvaluateGates');
    expect((await call({ scope: { tenantId: 't1' }, workItemId: 'wi_1', gates: ['GQ'] })).err).toBeNull();
    expect(evaluated[0].refreshedBefore).toEqual(['wi_1']);
    await call({ scope: { tenantId: 't1' }, workItemId: 'wi_1', gates: ['G6'] });
    await call({ scope: { tenantId: 't1' }, taskId: 'task_1', gates: ['G2'] });
    expect(refreshed).toEqual(['wi_1']);
  });
});
