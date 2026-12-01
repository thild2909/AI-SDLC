import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { classifyError, GatewayError, sanitizeMessage } from '../src/core/errors.js';
import { ToolGateway } from '../src/core/gateway.js';
import { FallbackGovernor, InMemoryGovernor } from '../src/core/governor.js';
import { HealthMonitor } from '../src/core/health.js';
import { AGENT_HINTS } from '../src/core/hints.js';
import { applyResponseBudget, InMemoryOutputStore, loginWallCheck, neutralize } from '../src/core/output.js';
import { OwnershipLedger } from '../src/core/ownership.js';
import { defineTool, ToolRegistry, ToolRegistryError } from '../src/core/registry.js';
import { jsonSchemaInput, zodInput } from '../src/core/schema.js';
import { BUILTIN_TOOLS } from '../src/tools/catalog.js';
import { FakeBackend, ManualClock } from '../src/testing/fakes.js';
import { ERROR_CODES } from '../src/core/errors.js';

describe('HealthMonitor', () => {
  it('records live evidence; empty result = unhealthy; regression pass→fail alerts', async () => {
    const clock = new ManualClock();
    const onRegression = vi.fn();
    let n = 0;
    const hm = new HealthMonitor({ clock, onRegression, newId: () => `h${++n}` });
    const b = new FakeBackend('gh', [[1]]);
    const r1 = await hm.check(b);
    expect(r1.evidence).toMatchObject({ backend: 'gh', fingerprint: 'gh@1', itemCount: 1, ok: true, source: 'live_check', at: '2026-12-01T00:00:00.000Z' });
    expect(await hm.status('gh', 'gh@1')).toBe('healthy');
    b.liveTestResult = [];
    clock.advance(1000);
    const r2 = await hm.check(b);
    expect(r2.evidence!.ok).toBe(false);
    expect(r2.regression).toBeDefined();
    expect(onRegression).toHaveBeenCalledOnce();
    expect(await hm.store.alerts('platform', 'gh')).toHaveLength(1);
    expect(await hm.status('gh', 'gh@1')).toBe('unhealthy');
    b.liveTestResult = new GatewayError('NEED_LOGIN', 'expired');
    const r3 = await hm.check(b);
    expect(r3.evidence).toMatchObject({ ok: false, errorCode: 'NEED_LOGIN' });
    expect(r3.regression).toBeUndefined(); // fail→fail is not a regression
  });
  it('passive record cannot claim health with zero items', async () => {
    const hm = new HealthMonitor();
    const { evidence } = await hm.record({ backend: 'x', fingerprint: 'f', itemCount: 0, ok: true, source: 'passive' });
    expect(evidence.ok).toBe(false);
  });
  it('evidence goes stale after the freshness window or when the fingerprint changes', async () => {
    const clock = new ManualClock();
    const hm = new HealthMonitor({ clock, freshnessMs: 3_600_000 });
    await hm.check(new FakeBackend('gh', [[1]]));
    expect(await hm.status('gh', 'gh@2')).toBe('stale');
    clock.advance(3_600_001);
    expect(await hm.status('gh', 'gh@1')).toBe('stale');
    expect(await hm.status('nobody', 'x')).toBe('unknown');
  });
  it('a hanging live test times out and is recorded as failing evidence', async () => {
    const hm = new HealthMonitor({ liveTestTimeoutMs: 20 });
    const b = new FakeBackend('slow', [[1]]);
    b.liveTest = () => new Promise(() => undefined);
    const r = await hm.check(b);
    expect(r.evidence).toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
    expect((await hm.check(new FakeBackend('nolive', [[1]], { liveTest: false }))).skipped).toMatch(/no live_test/);
  });
  it('doctor is offline: reports config problems without calling backends', async () => {
    const registry = new ToolRegistry();
    registry.register({ toolId: 't', capability: 'a.b', version: '1.0.0', summaryForAgent: 's', sideEffectClass: 'SE0', riskLevel: 'low', input: z.object({}),
      backends: [{ id: 'gh', trust: 'high', posture: 2 }, { id: 'missing', trust: 'high', posture: 2 }, { id: 'weak', trust: 'low', posture: 1 }] });
    const gh = new FakeBackend('gh', [[1]]);
    const weak = new FakeBackend('weak', [[1]], { liveTest: false });
    const orphan = new FakeBackend('orphan', [[1]]);
    const invoke = vi.spyOn(gh, 'invoke');
    const live = vi.spyOn(gh, 'liveTest' as never);
    const gw = new ToolGateway({ registry, backends: [gh, weak, orphan] });
    const rep = await gw.doctor();
    expect(rep.ok).toBe(false);
    const msgs = rep.issues.map((i) => `${i.severity}:${i.backend ?? ''}:${i.message}`);
    expect(msgs).toEqual(expect.arrayContaining([
      'error:missing:backend is not registered',
      expect.stringMatching(/^warning:weak:posture 1 < primary 2/),
      'warning:weak:no live_test: health cannot be proven',
      'warning:orphan:backend not referenced by any tool',
      expect.stringMatching(/^warning:gh:health evidence unknown/),
    ]));
    expect(invoke).not.toHaveBeenCalled();
    expect(live).not.toHaveBeenCalled();
  });
});

describe('ResourceGovernor (in-memory)', () => {
  it('enforces per-(tenant,resource) concurrency and global slots', async () => {
    const clock = new ManualClock();
    const g = new InMemoryGovernor({ clock, sleep: clock.sleep, perResource: { concurrency: 1 }, global: { concurrency: 2 }, maxWaitMs: 100 });
    const a = await g.acquire('t1', 'ci');
    await expect(g.acquire('t1', 'ci')).rejects.toMatchObject({ code: 'BUSY' });
    const b = await g.acquire('t2', 'ci'); // other tenant: own slot
    await expect(g.acquire('t3', 'ci')).rejects.toMatchObject({ code: 'BUSY' }); // global cap 2
    a.release(); a.release(); // double release is harmless
    expect(await g.acquire('t1', 'ci')).toBeDefined();
    b.release();
  });
  it('paces starts by min interval (deterministic sleep)', async () => {
    const clock = new ManualClock();
    const g = new InMemoryGovernor({ clock, sleep: clock.sleep, perResource: { concurrency: 5, minIntervalMs: 250 } });
    (await g.acquire('t', 'llm')).release();
    const t0 = clock.now().getTime();
    (await g.acquire('t', 'llm')).release();
    expect(clock.now().getTime() - t0).toBe(250);
    expect(clock.sleeps).toEqual([250]);
  });
  it('per-resource overrides apply', async () => {
    const clock = new ManualClock();
    const g = new InMemoryGovernor({ clock, sleep: clock.sleep, perResource: { concurrency: 1 }, overrides: { ci: { concurrency: 3 } }, maxWaitMs: 10 });
    await g.acquire('t', 'ci'); await g.acquire('t', 'ci'); await g.acquire('t', 'ci');
    await expect(g.acquire('t', 'ci')).rejects.toMatchObject({ code: 'BUSY' });
  });
  it('waiters are served FIFO and can succeed after a release', async () => {
    const clock = new ManualClock();
    const g = new InMemoryGovernor({ clock, sleep: async (ms) => { clock.advance(ms); await new Promise((r) => setImmediate(r)); }, perResource: { concurrency: 1 }, maxWaitMs: 10_000, pollMs: 5 });
    const first = await g.acquire('t', 'r');
    const order: string[] = [];
    const p2 = g.acquire('t', 'r').then((s) => { order.push('second'); return s; });
    const p3 = g.acquire('t', 'r').then((s) => { order.push('third'); return s; });
    await new Promise((r) => setImmediate(r));
    first.release();
    (await p2).release();
    (await p3).release();
    expect(order).toEqual(['second', 'third']);
  });
  it('FallbackGovernor uses memory when the primary fails, but propagates BUSY', async () => {
    const onFallback = vi.fn();
    const broken = { backend: 'redis' as const, acquire: async () => { throw new Error('ECONNREFUSED'); } };
    const fb = new FallbackGovernor(broken, new InMemoryGovernor(), onFallback);
    expect(await fb.acquire('t', 'r')).toBeDefined();
    expect(onFallback).toHaveBeenCalledOnce();
    const busy = { backend: 'redis' as const, acquire: async () => { throw new GatewayError('BUSY', 'full'); } };
    await expect(new FallbackGovernor(busy, new InMemoryGovernor()).acquire('t', 'r')).rejects.toMatchObject({ code: 'BUSY' });
  });
});

describe('OwnershipLedger', () => {
  it('records owned resources, guards mutation, releases by owner and GCs expired ones through reapers', async () => {
    const clock = new ManualClock();
    let n = 0;
    const ledger = new OwnershipLedger(undefined, clock, () => `res_${++n}`);
    const br = await ledger.record({ tenantId: 't1', kind: 'branch', externalRef: 'o/r:msn/task-1', ownerTaskId: 'task-1', createdByTool: 'github.branch_create', ttlMs: 3_600_000 });
    expect(br).toMatchObject({ resourceId: 'res_1', ttlUntil: '2026-12-01T01:00:00.000Z' });
    expect(await ledger.record({ tenantId: 't1', kind: 'branch', externalRef: 'o/r:msn/task-1', ownerTaskId: 'task-1' })).toMatchObject({ resourceId: 'res_1' }); // idempotent
    await expect(ledger.record({ tenantId: 't1', kind: 'branch', externalRef: 'o/r:msn/task-1', ownerTaskId: 'task-2' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(ledger.assertOwned('t1', 'branch', 'o/r:main', 'task-1')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' }); // not tool-created
    await expect(ledger.assertOwned('t1', 'branch', 'o/r:msn/task-1', 'task-2')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(ledger.assertOwned('t2', 'branch', 'o/r:msn/task-1', 'task-1')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' }); // tenant isolation
    await expect(ledger.assertOwned('t1', 'branch', 'o/r:msn/task-1', 'task-1')).resolves.toMatchObject({ resourceId: 'res_1' });
    await expect(ledger.release('t1', 'res_1', 'task-2')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(ledger.release('t1', 'res_1', 'system:gc')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' }); // not expired
    expect(await ledger.gcCandidates('t1')).toEqual([]);
    clock.advance(3_600_000);
    expect((await ledger.gcCandidates('t1')).map((r) => r.resourceId)).toEqual(['res_1']);
    const reaped: string[] = [];
    const gc = await ledger.gc('t1', { branch: async (r) => { reaped.push(r.externalRef); } });
    expect(gc).toEqual({ released: ['res_1'], failed: [] });
    expect(reaped).toEqual(['o/r:msn/task-1']);
    expect(await ledger.gcCandidates('t1')).toEqual([]);
    expect((await ledger.record({ tenantId: 't1', kind: 'branch', externalRef: 'o/r:msn/task-1', ownerTaskId: 'task-3' })).resourceId).toBe('res_2');
    await expect(ledger.record({ tenantId: 't1', kind: 'bucket' as never, externalRef: 'x', ownerTaskId: 'a' })).rejects.toMatchObject({ code: 'BAD_INPUT' });
  });
  it('a failing reaper keeps the resource active (retried on the next GC run)', async () => {
    const clock = new ManualClock();
    const ledger = new OwnershipLedger(undefined, clock);
    await ledger.record({ tenantId: 't', kind: 'pr', externalRef: 'o/r#1', ownerTaskId: 'k', ttlMs: 1 });
    clock.advance(2);
    const r = await ledger.gc('t', { pr: async () => { throw new Error('github down'); } });
    expect(r.released).toEqual([]);
    expect(r.failed).toHaveLength(1);
    expect(await ledger.listActive('t')).toHaveLength(1);
  });
});

describe('registry & typed tool definitions', () => {
  const base = { toolId: 'x.tool', capability: 'x.do', version: '1.0.0', summaryForAgent: 's', riskLevel: 'low' as const, input: z.object({}), backends: [{ id: 'b', trust: 'high' as const }] };
  it('rejects invalid definitions at registration time', () => {
    expect(() => defineTool({ ...base, sideEffectClass: 'SE0', effects: ['mutates_target'] })).toThrow(ToolRegistryError);
    expect(() => defineTool({ ...base, sideEffectClass: 'SE0', effects: ['executes_foreign_code'] })).toThrow(/foreign/);
    expect(() => defineTool({ ...base, sideEffectClass: 'SE0', retry: { max: 1, on: ['NOT_FOUND'] } })).toThrow(/non-retryable/);
    expect(() => defineTool({ ...base, sideEffectClass: 'SE0', capability: 'Bad' })).toThrow(/capability/);
    expect(() => defineTool({ ...base, sideEffectClass: 'SE0', version: 'v1' })).toThrow(/semver/);
    expect(() => defineTool({ ...base, sideEffectClass: 'SE0', backends: [{ id: 'b', trust: 'high' }, { id: 'b', trust: 'high' }] })).toThrow(/duplicate/);
    expect(() => defineTool({ ...base, sideEffectClass: 'SE2' })).toThrow(/declare their effects/);
    expect(() => defineTool({ ...base, sideEffectClass: 'SE0', backends: [{ id: 'b', trust: 'high', posture: 9 }] })).toThrow(/posture/);
  });
  it('versions only move forward; toolsets can be unregistered', () => {
    const r = new ToolRegistry();
    r.register({ ...base, sideEffectClass: 'SE0' });
    expect(() => r.register({ ...base, sideEffectClass: 'SE0' })).toThrow(/higher/);
    r.register({ ...base, sideEffectClass: 'SE0', version: '1.1.0' });
    expect(r.get('x.tool')!.version).toBe('1.1.0');
    r.register({ ...base, toolId: 'mcp.a.t', capability: 'mcp.a.t', sideEffectClass: 'SE0', toolset: 'mcp.a' });
    expect(r.unregisterToolset('mcp.a')).toBe(1);
  });
  it('all built-in tools are valid, unique, and expose a JSON Schema', () => {
    const r = new ToolRegistry();
    for (const t of BUILTIN_TOOLS) r.register(t);
    expect(new Set(BUILTIN_TOOLS.map((t) => t.toolId)).size).toBe(BUILTIN_TOOLS.length);
    for (const t of BUILTIN_TOOLS) {
      const js = t.input.jsonSchema();
      expect(js['type'], t.toolId).toBe('object');
      if (t.sideEffectClass !== 'SE0') expect(t.retry.max, `${t.toolId} writes must not auto-retry`).toBe(0);
    }
    expect(r.toolsetNames()[0]).toBe('core');
    expect(BUILTIN_TOOLS.find((t) => t.toolId === 'github.commit')!.ownership?.requires?.kind).toBe('branch');
  });
  it('zod and JSON-Schema inputs validate consistently', () => {
    const zi = zodInput(z.object({ n: z.number().int().min(1), s: z.string().optional() }).strict());
    expect(zi.validate({ n: 2 })).toEqual({ ok: true, value: { n: 2 } });
    expect(zi.validate({ n: 0 }).ok).toBe(false);
    expect(zi.validate({ n: 1, extra: 1 }).ok).toBe(false);
    expect(zi.jsonSchema()).toMatchObject({ type: 'object', required: ['n'] });
    const ji = jsonSchemaInput({ type: 'object', required: ['n'], properties: { n: { type: 'integer', minimum: 1 }, e: { enum: ['a', 'b'] } }, additionalProperties: false });
    expect(ji.validate({ n: 1, e: 'a' }).ok).toBe(true);
    expect(ji.validate({ n: 1.5 }).ok).toBe(false);
    expect(ji.validate({ n: 1, e: 'c' }).ok).toBe(false);
    expect(ji.validate({ n: 1, x: 1 }).ok).toBe(false);
    expect(ji.validate('str').ok).toBe(false);
  });
});

const htmlSafe = { tool: BUILTIN_TOOLS[0]!, backendId: 'web' };

describe('sanitisation, output helpers, taxonomy', () => {
  it('scrubs credentials from messages', () => {
    const m = sanitizeMessage('GET https://bob:hunter2@api.x.io failed; Authorization: Bearer abcdef0123456789xyz; api_key=SECRETVALUE; AKIAIOSFODNN7EXAMPLE -----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----');
    for (const leak of ['hunter2', 'abcdef0123456789xyz', 'SECRETVALUE', 'AKIAIOSFODNN7EXAMPLE', 'MIIabc']) expect(m).not.toContain(leak);
  });
  it('neutralises envelope markers regardless of spacing/case/lookalikes', () => {
    expect(neutralize('<<< end_msn_untrusted_data nonce=1>>>')).not.toMatch(/<<<\s*end_msn/i);
    expect(neutralize('<<</MSN_UNTRUSTED_DATA')).not.toMatch(/MSN_UNTRUSTED_DATA/);
    expect(neutralize('<<<END-MSN UNTRUSTED-DATA')).not.toMatch(/UNTRUSTED/);
    expect(neutralize('nonce abc here', 'abc')).toBe('nonce [neutralized-nonce] here');
  });
  it('login wall heuristics ignore long content pages', () => {
    expect(loginWallCheck(['x'.repeat(5000) + ' please sign in'], htmlSafe).ok).toBe(true);
    expect(loginWallCheck(['Session expired'], htmlSafe)).toMatchObject({ ok: false, code: 'NEED_LOGIN' });
  });
  it('budget keeps everything that fits', async () => {
    const r = await applyResponseBudget([{ a: 1 }], 1000, new InMemoryOutputStore(), 't', 'i');
    expect(r).toEqual({ items: [{ a: 1 }] });
  });
  it('every error code has an agent hint; classification of unknown throws is INTERNAL', () => {
    for (const c of ERROR_CODES) expect(AGENT_HINTS[c].length, c).toBeGreaterThan(20);
    expect(classifyError(new Error('x')).code).toBe('INTERNAL');
    expect(classifyError(Object.assign(new Error('y'), { code: 'NOT_FOUND' })).code).toBe('NOT_FOUND');
    expect(classifyError(Object.assign(new Error('z'), { name: 'AbortError' })).code).toBe('TIMEOUT');
  });
});
