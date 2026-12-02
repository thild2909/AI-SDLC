/** Context & Models — pure logic: template validation (zod mirror of the Python model), version diff, usage math,
 * gateway admin client, provider-credential input rules, tRPC RBAC with a fake service. */
import { describe, expect, it } from 'vitest';
import { HttpModelGatewayAdmin } from '../src/context-models/clients.js';
import { loadDefaultTemplates } from '../src/context-models/context-models.service.js';
import { diffTemplates, SetCredentialInput, templateErrors, validateTemplate, type ContextTemplate } from '../src/context-models/model.js';
import { registerContextModels } from '../src/context-models/registry.js';
import { percentile, usageReport, type UsageAggregates } from '../src/context-models/usage.js';
import { createCaller } from '../src/trpc/router.js';

const defaults = loadDefaultTemplates();
const base = (): ContextTemplate => structuredClone(defaults.get('developer.feature')!);
const withSource = (t: ContextTemplate, source: string, patch: Record<string, unknown>) => ({ ...t, sources: t.sources.map((s) => (s.source === source ? { ...s, ...patch } : s)) });

describe('context templates', () => {
  it('every repository default validates and covers every agent role', () => {
    expect(defaults.size).toBeGreaterThanOrEqual(13);
    const roles = new Set([...defaults.values()].map((t) => t.agent_role));
    expect(roles.size).toBe(24); // 13 + designer (SDLC stage 4) + database / frontend / backend / monitoring + ai_engineer / integration / compliance / test_planner / estimator / supervisor
    for (const t of defaults.values()) expect(templateErrors(t)).toEqual([]);
  });

  it.each([
    [(t: ContextTemplate) => ({ ...t, template_id: 'qa.feature' }), "template_id must be 'developer.feature'"],
    [(t: ContextTemplate) => withSource(t, 'requirement', { required: false }), 'requirement source'],
    [(t: ContextTemplate) => withSource(t, 'requirement', { compression: 'truncate' }), 'cannot be compressed'],
    [(t: ContextTemplate) => withSource(t, 'code', { priority: 85 }), 'priority 85 is used by more than one'],
    [(t: ContextTemplate) => withSource(t, 'code', { budget_share: 0.95 }), '> 1.0'],
    [(t: ContextTemplate) => withSource(t, 'code', { budget_share: 0 }), 'needs budget_share > 0'],
    [(t: ContextTemplate) => withSource(t, 'code', { memory_types: ['failure'] }), 'memory_types is only allowed'],
    [(t: ContextTemplate) => withSource(t, 'memory', { memory_types: ['failure'] }), 'cannot claim the same memory_types'],
    [(t: ContextTemplate) => withSource(t, 'code', { compression: 'digest' }), 'digest'],
    [(t: ContextTemplate) => withSource(t, 'code', { freshness: { max_turn_age: 2 } }), 'max_turn_age only applies'],
    [(t: ContextTemplate) => ({ ...t, sources: [...t.sources, { ...t.sources[1]!, priority: 3 }] }), 'declared more than once'],
    [(t: ContextTemplate) => ({ ...t, reserve_share: 0.9 }), 'reserve_share'],
    [(t: ContextTemplate) => ({ ...t, extra: 1 }), 'Unrecognized key'],
  ])('rejects invalid templates (%#)', (mutate, needle) => {
    const r = validateTemplate(mutate(base()));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('\n')).toContain(needle);
  });

  it('drops $schema, fills defaults and diffs versions field by field', () => {
    const r = validateTemplate({ $schema: '../schema/context-template.schema.json', ...base() });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect('$schema' in r.template).toBe(false);
    const b = withSource({ ...r.template, title: 'New title' }, 'code', { budget_share: 0.2, ranking: 'recency' });
    const d = diffTemplates(r.template, b);
    expect(d).toEqual(expect.arrayContaining([
      { path: 'title', from: 'Developer — feature', to: 'New title' },
      { path: 'sources.code.budget_share', from: 0.24, to: 0.2 },
      { path: 'sources.code.ranking', from: 'score', to: 'recency' },
    ]));
    expect(diffTemplates(r.template, r.template)).toEqual([]);
    const removed = diffTemplates(r.template, { ...r.template, sources: r.template.sources.filter((s) => s.source !== 'docs') });
    expect(removed).toEqual([expect.objectContaining({ path: 'sources.docs', to: null })]);
  });
});

describe('usage math', () => {
  it('percentile matches percentile_cont', () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBeCloseTo(9.1);
  });
  it('derives shares, error rates and cost per verified task', () => {
    const agg: UsageAggregates = {
      totals: { calls: 10, errors: 2, rateLimited: 1, budgetExceeded: 0, costUsd: 4, tokensIn: 100, tokensOut: 50, cacheReadTokens: 30, cacheHits: 5, p50Ms: 100, p90Ms: 300 },
      byModel: [{ key: 'claude-sonnet', calls: 6, errors: 1, costUsd: 3, tokens: 100 }, { key: 'gpt', calls: 4, errors: 1, costUsd: 1, tokens: 50 }],
      byAgent: [{ key: 'developer', calls: 10, errors: 2, costUsd: 4, tokens: 150 }], byProject: [], byDeployment: [],
      errorClasses: [{ key: 'transient', count: 1 }, { key: 'rate_limit', count: 1 }],
      daily: [{ date: '2026-12-02', calls: 4, errors: 0, rateLimited: 0, costUsd: 1, p50Ms: 1, p90Ms: 2 }, { date: '2026-12-01', calls: 6, errors: 2, rateLimited: 1, costUsd: 3, p50Ms: 1, p90Ms: 2 }],
      tasks: { tasksWithUsage: 4, verifiedTasks: 2, failedTasks: 1, taskSpendUsd: 3, verifiedTaskSpendUsd: 1, unattributedSpendUsd: 1 },
    };
    const r = usageReport(agg, { days: 14, since: 'x', projectId: null });
    expect(r.costPerVerifiedTaskUsd).toBe(1.5); // ALL task spend / verified tasks (KPI 6)
    expect(r.avgVerifiedTaskCostUsd).toBe(0.5);
    expect(r.tasks.verificationYield).toBe(0.5);
    expect(r.totals).toMatchObject({ errorRate: 0.2, cacheHitRate: 0.5, rateLimitRate: 0.1 });
    expect(r.byModel.map((m) => [m.key, m.share, m.errorRate])).toEqual([['claude-sonnet', 0.75, 0.1667], ['gpt', 0.25, 0.25]]);
    expect(r.errorClasses.map((e) => e.share)).toEqual([0.5, 0.5]);
    expect(r.daily.map((d) => d.date)).toEqual(['2026-12-01', '2026-12-02']);
    expect(usageReport({ ...agg, tasks: { ...agg.tasks, verifiedTasks: 0 } }, r.window).costPerVerifiedTaskUsd).toBeNull();
  });
});

describe('model gateway admin client', () => {
  it('sends the service token + tenant and maps errors', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith('/admin/routing')) return new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 503 });
      if (url.includes('/providers/x/test')) return new Response(JSON.stringify({ error: { message: 'pending is version 3' } }), { status: 409 });
      return new Response(JSON.stringify({ ok: true, errors: [], warnings: ['w'], hash: 'h', effective: {} }), { status: 200 });
    }) as unknown as typeof fetch;
    const c = new HttpModelGatewayAdmin('http://gw:4000/', 'tok', 1000, fetchFn);
    expect(await c.validate('t1', { tiers: {} })).toMatchObject({ ok: true, warnings: ['w'], hash: 'h' });
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(calls[0]!.url).toBe('http://gw:4000/admin/routing/validate');
    expect(h.authorization).toBe('Bearer tok');
    expect(h['x-msn-tenant-id']).toBe('t1');
    await expect(c.routing('t1')).rejects.toMatchObject({ code: 'UPSTREAM_TRANSIENT' });
    await expect(c.providerAction('t1', 'x', 'test', {})).rejects.toMatchObject({ code: 'CONFLICT' });
    const down = new HttpModelGatewayAdmin('http://gw', 'tok', 1000, (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch);
    await expect(down.deployments('t1')).rejects.toMatchObject({ code: 'UPSTREAM_TRANSIENT' });
  });
});

describe('provider credential input (binding contract)', () => {
  it.each([
    [{ providerId: 'anthropic', kind: 'anthropic', secret: 'sk-ant-123456789' }, true],
    [{ providerId: 'my-bedrock', kind: 'bedrock', region: 'us-east-1', secret: { accessKeyId: 'AK', secretAccessKey: 'SK' } }, true],
    [{ providerId: 'my-bedrock', kind: 'bedrock', region: 'us-east-1', secret: 'flat' }, false],
    [{ providerId: 'my-bedrock', kind: 'bedrock', secret: { accessKeyId: 'AK', secretAccessKey: 'SK' } }, false],
    [{ providerId: 'az', kind: 'azure', secret: 'k-123456789' }, false],
    [{ providerId: 'az', kind: 'azure', apiBase: 'https://x.openai.azure.com', secret: 'k-123456789' }, true],
    [{ providerId: 'local', kind: 'ollama' }, true],
    [{ providerId: 'local', kind: 'ollama', secret: 'x' }, false],
    [{ providerId: 'ds', kind: 'deepseek' }, false],
    [{ providerId: 'Bad Id', kind: 'openai', secret: 'k' }, false],
    [{ providerId: 'co', kind: 'cohere', secret: 'k' }, false],
  ])('%j → valid=%s', (input, ok) => { expect(SetCredentialInput.safeParse(input).success).toBe(ok); });
});

describe('tRPC contextModels RBAC', () => {
  const calls: string[] = [];
  const fake = new Proxy({}, { get: (_t, k: string) => async () => { calls.push(k); return k === 'listProviders' ? [] : { ok: k }; } });
  const facade = {};
  registerContextModels(facade, fake as never);
  const caller = (roles: string[]) => createCaller({ facade: facade as never, auth: { tenantId: 't1', principal: { id: 'u', kind: 'human', roles }, roles, kind: 'user', subject: 'u' } });

  it('viewers read; lead writes templates; admin changes routing and credentials; members list providers', async () => {
    await expect(caller(['viewer']).contextModels.templates.list({})).resolves.toBeDefined();
    await expect(caller(['viewer']).contextModels.usage({ days: 7 })).resolves.toBeDefined();
    await expect(caller(['viewer']).contextModels.providers.list()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller(['member']).contextModels.providers.list()).resolves.toEqual([]);
    const doc = base() as unknown as Record<string, unknown>;
    await expect(caller(['member']).contextModels.templates.createVersion({ templateId: 'developer.feature', doc })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller(['lead']).contextModels.templates.createVersion({ templateId: 'developer.feature', doc })).resolves.toBeDefined();
    await expect(caller(['viewer']).contextModels.manifests.preview({ taskId: 'T-1' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller(['member']).contextModels.manifests.preview({ taskId: 'T-1' })).resolves.toBeDefined();
    await expect(caller(['lead']).contextModels.models.requestChange({ environment: 'production', override: {}, summary: 'swap' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller(['admin']).contextModels.models.applyChange({ changeId: 'rc_1' })).resolves.toBeDefined();
    await expect(caller(['lead']).contextModels.providers.setCredential({ providerId: 'openai', kind: 'openai', secret: 'sk-1234567890' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller(['admin']).contextModels.providers.setCredential({ providerId: 'openai', kind: 'openai', secret: 'sk-1234567890' })).resolves.toBeDefined();
    await expect(caller(['admin']).contextModels.providers.test({ providerId: 'openai' })).resolves.toBeDefined();
    expect(calls).toEqual(expect.arrayContaining(['listTemplates', 'usage', 'listProviders', 'createVersion', 'preview', 'apply', 'setCredential', 'testProvider']));
  });
});
