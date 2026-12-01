/** Integration tests for the Redis-backed resource governor against the local compose Redis (skipped when down). */
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ulid } from 'ulid';
import { FallbackGovernor, InMemoryGovernor, RedisGovernor } from '../src/core/governor.js';

const URL = process.env['MSN_REDIS_URL'] ?? 'redis://:msn_dev_password@localhost:56379/0';
const available = await (async () => {
  const r = new Redis(URL, { lazyConnect: true, maxRetriesPerRequest: 0, connectTimeout: 1500, enableOfflineQueue: false });
  r.on('error', () => undefined);
  try { await r.connect(); return (await r.ping()) === 'PONG'; } catch { return false; } finally { r.disconnect(); }
})();

describe.skipIf(!available)('RedisGovernor (shared slots + pacing across replicas)', () => {
  let redis: Redis;
  let redis2: Redis;
  const prefix = `msn:test:gov:${ulid().toLowerCase()}`;
  beforeAll(() => {
    redis = new Redis(URL);
    redis2 = new Redis(URL);
  });
  afterAll(async () => {
    const keys = await redis.keys(`${prefix}*`);
    if (keys.length) await redis.del(...keys);
    redis.disconnect(); redis2.disconnect();
  });

  it('enforces per-(tenant,resource) slots across two governor instances (two replicas)', async () => {
    const a = new RedisGovernor(redis, { prefix, perResource: { concurrency: 1 }, global: { concurrency: 10 }, maxWaitMs: 100, pollMs: 20 });
    const b = new RedisGovernor(redis2, { prefix, perResource: { concurrency: 1 }, global: { concurrency: 10 }, maxWaitMs: 100, pollMs: 20 });
    const s1 = await a.acquire('t1', 'ci');
    await expect(b.acquire('t1', 'ci')).rejects.toMatchObject({ code: 'BUSY' });
    const other = await b.acquire('t2', 'ci'); // another tenant has its own slot
    await s1.release();
    const s2 = await b.acquire('t1', 'ci');
    await s2.release(); await other.release();
  });

  it('enforces the global cap', async () => {
    const p = `${prefix}:g`;
    const g = new RedisGovernor(redis, { prefix: p, perResource: { concurrency: 5 }, global: { concurrency: 2 }, maxWaitMs: 60, pollMs: 20 });
    const x = await g.acquire('t1', 'a'); const y = await g.acquire('t2', 'b');
    await expect(g.acquire('t3', 'c')).rejects.toMatchObject({ code: 'BUSY' });
    await x.release(); await y.release();
  });

  it('waits for a released slot within maxWait', async () => {
    const g = new RedisGovernor(redis, { prefix: `${prefix}:w`, perResource: { concurrency: 1 }, maxWaitMs: 2000, pollMs: 20 });
    const s = await g.acquire('t', 'r');
    setTimeout(() => { void s.release(); }, 150);
    const t0 = Date.now();
    const s2 = await g.acquire('t', 'r');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100);
    await s2.release();
  });

  it('paces starts by the minimum interval', async () => {
    const g = new RedisGovernor(redis, { prefix: `${prefix}:p`, perResource: { concurrency: 5, minIntervalMs: 200 }, maxWaitMs: 2000 });
    await (await g.acquire('t', 'llm')).release();
    const t0 = Date.now();
    await (await g.acquire('t', 'llm')).release();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
  });

  it('a crashed holder (never released) loses its slot when the lease expires', async () => {
    const g = new RedisGovernor(redis, { prefix: `${prefix}:l`, perResource: { concurrency: 1 }, leaseMs: 200, maxWaitMs: 1000, pollMs: 25 });
    await g.acquire('t', 'r'); // never released
    const t0 = Date.now();
    const s = await g.acquire('t', 'r');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(150);
    await s.release();
  });
});

describe('FallbackGovernor with an unreachable Redis', () => {
  it('falls back to the in-memory governor', async () => {
    const dead = new Redis('redis://127.0.0.1:1/0', { lazyConnect: true, maxRetriesPerRequest: 0, enableOfflineQueue: false, connectTimeout: 300, retryStrategy: () => null });
    dead.on('error', () => undefined);
    let fellBack = 0;
    const g = new FallbackGovernor(new RedisGovernor(dead), new InMemoryGovernor({ perResource: { concurrency: 1 }, maxWaitMs: 10 }), () => { fellBack++; });
    const s = await g.acquire('t', 'r');
    expect(fellBack).toBe(1);
    await expect(g.acquire('t', 'r')).rejects.toMatchObject({ code: 'BUSY' }); // memory limits still apply
    await s.release();
    dead.disconnect();
  });
});
