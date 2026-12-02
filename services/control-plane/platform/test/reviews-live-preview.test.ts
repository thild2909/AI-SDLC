import { testConfig } from '../src/config/config.js';
import { describe, expect, it } from 'vitest';
import { FakeCodeReviewAgent } from '../src/reviews/clients.js';
import { previewAccessUrl, previewSourceOf, signPreviewAccess, type PreviewRunnerClient, type PreviewSourceDto, type RunnerPreview } from '../src/reviews/live-preview.js';
import { ReviewService } from '../src/reviews/reviews.service.js';

/** Golden vector shared with preview-runner/test/runner.test.ts: both sides must produce / accept exactly this token. */
const GOLDEN = 'eyJwIjoiYWJjZGVmZ2gxMiIsImUiOjUwMDB9.FGoAOms2y7eYWOJAchKmcmRb4uOGMvcU7ttYi4K0seE';
const expOf = (token: string) => (JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString()) as { p: string; e: number });

const H = 'a'.repeat(40);

describe('previewSourceOf', () => {
  it('agent change sets run from the work item integration repository; PRs from GitHub', () => {
    expect(previewSourceOf({ source: 'harness', sourceRef: 'wi:w1', workItemId: 'w1', headCommit: H }, null)).toEqual({ ok: true, source: { kind: 'integration', workItem: 'w1', commit: H } });
    expect(previewSourceOf({ source: 'github_pr', sourceRef: 'acme/app#7', workItemId: null, headCommit: 'b'.repeat(40) }, null))
      .toEqual({ ok: true, source: { kind: 'git', url: 'https://github.com/acme/app.git', commit: 'b'.repeat(40) } });
    expect(previewSourceOf({ source: 'harness', sourceRef: 'wi:w1', workItemId: 'w1', headCommit: H }, 'c'.repeat(40))).toMatchObject({ ok: true, source: { commit: 'c'.repeat(40) } });
  });
  it('explains what cannot run', () => {
    expect(previewSourceOf({ source: 'manual', sourceRef: 'paste', workItemId: null, headCommit: null }, null)).toMatchObject({ ok: false, reason: expect.stringContaining('pasted diff') });
    expect(previewSourceOf({ source: 'harness', sourceRef: 'wi:w1', workItemId: 'w1', headCommit: null }, null)).toMatchObject({ ok: false, reason: expect.stringContaining('no head commit') });
    expect(previewSourceOf({ source: 'harness', sourceRef: 'task:t', workItemId: null, headCommit: H }, null)).toMatchObject({ ok: false });
  });
  it('access links use the runner token format (golden vector) with the configured lifetime', () => {
    const secret = 'z'.repeat(40);
    expect(signPreviewAccess(secret, 'abcdefgh12', 5000)).toBe(GOLDEN);
    const url = new URL(previewAccessUrl({ domain: 'preview.example.dev', accessSecret: secret, accessTtlSec: 600 }, 'abcdefgh12', 1000));
    expect(url.host).toBe('abcdefgh12.preview.example.dev');
    expect(expOf(url.searchParams.get('__msn_access')!)).toEqual({ p: 'abcdefgh12', e: 1600 });
  });
});

describe('ReviewService live preview (fake store + fake runner)', () => {
  const cs = { changeSetId: 'cs1', tenantId: 't', projectId: 'p', workItemId: 'w1', taskId: null, source: 'harness', sourceRef: 'wi:w1', currentRevision: 1, headCommit: H, baseCommit: null };
  const store = {
    runInTx: (_t: string, fn: (ctx: unknown) => unknown) => fn({ tenantId: 't' }),
    getChangeSet: async (_c: unknown, id: string) => (id === 'cs1' ? cs : id === 'manual' ? { ...cs, changeSetId: 'manual', source: 'manual', headCommit: null } : null),
    getRevision: async () => ({ revision: 1, headCommit: H }),
  };
  const events: { eventType: string; payload: Record<string, unknown> }[] = [];
  const sink = { emit: async (e: { eventType: string; payload: Record<string, unknown> }) => { events.push(e); } };
  const runs = new Map<string, RunnerPreview>();
  const started: { tenant: string; source: PreviewSourceDto }[] = [];
  const view = (status: RunnerPreview['status']): RunnerPreview => ({ id: 'abcdefgh12', changeSetId: 'cs1', commit: H, status, framework: 'vite', error: null, createdAt: 'x', updatedAt: 'x', readyAt: null, expiresAt: null });
  const client: PreviewRunnerClient = {
    async start(tenant, _cs, source) { started.push({ tenant, source }); runs.set('cs1', view('preparing')); return runs.get('cs1')!; },
    async lookup(_t, csId) { return runs.get(csId) ?? null; },
    async get() { return null; },
    async stop() { const p = { ...runs.get('cs1')!, status: 'stopped' as const }; runs.set('cs1', p); return p; },
    async logs() { return 'npm ci\nbuilt'; },
  };
  const base = { store: store as never, evidence: {} as never, workflows: {} as never, workItems: {} as never, agent: new FakeCodeReviewAgent(), events: sink as never,
    clock: { now: () => new Date(1_000_000_000) }, previewUrl: async () => 'https://staging.example.dev/' };
  const svc = new ReviewService({ ...base, livePreview: { client, domain: 'preview.example.dev', accessSecret: 's'.repeat(40), accessTtlSec: 600 } });
  const ann = { id: 'ann', kind: 'human' as const, roles: ['member'] };

  it('reports state, starts from the integration repository, links only when ready, stops', async () => {
    expect(await svc.previewState('t', ann, 'cs1')).toEqual({ configured: true, canRun: true, reason: null, commit: H, preview: null, accessUrl: null, externalUrl: 'https://staging.example.dev/' });
    const s1 = await svc.startPreview('t', ann, 'cs1');
    expect(started).toEqual([{ tenant: 't', source: { kind: 'integration', workItem: 'w1', commit: H } }]);
    expect(s1.preview?.status).toBe('preparing');
    expect(s1.accessUrl).toBeNull();
    expect(events.map((e) => e.eventType)).toContain('review.preview_started');
    runs.set('cs1', view('ready'));
    const s2 = await svc.previewState('t', ann, 'cs1');
    expect(s2.accessUrl).toMatch(/^https:\/\/abcdefgh12\.preview\.example\.dev\/\?__msn_access=/);
    expect(await svc.previewLogs('t', ann, 'cs1')).toEqual({ logs: 'npm ci\nbuilt' });
    expect((await svc.stopPreview('t', ann, 'cs1')).preview?.status).toBe('stopped');
    expect(events.map((e) => e.eventType)).toContain('review.preview_stopped');
  });
  it('refuses what cannot run and says when the runner is not configured', async () => {
    await expect(svc.startPreview('t', ann, 'manual')).rejects.toMatchObject({ code: 'BAD_INPUT' });
    expect(await svc.previewState('t', ann, 'manual')).toMatchObject({ configured: true, canRun: false, reason: expect.stringContaining('pasted diff') });
    const off = new ReviewService(base);
    expect(await off.previewState('t', ann, 'cs1')).toMatchObject({ configured: false, canRun: false, reason: 'the preview runner is not configured on this platform', externalUrl: 'https://staging.example.dev/' });
    await expect(off.startPreview('t', ann, 'cs1')).rejects.toMatchObject({ code: 'BAD_INPUT' });
  });
});

describe('live preview config', () => {
  it('empty compose values mean "not configured", not a crash', () => {
    const c = testConfig({ MSN_PREVIEW_RUNNER_URL: '', MSN_PREVIEW_API_TOKEN: '', MSN_PREVIEW_ACCESS_SECRET: '', MSN_PREVIEW_DOMAIN: '' });
    expect(c.MSN_PREVIEW_RUNNER_URL).toBeUndefined();
    expect(c.MSN_PREVIEW_API_TOKEN).toBeUndefined();
    expect(c.MSN_PREVIEW_DOMAIN).toBeUndefined();
    expect(() => testConfig({ MSN_PREVIEW_API_TOKEN: 'short' })).toThrow();
  });
});
