/**
 * Resource Governor (Agent Reach AR6): concurrency slots + minimum-interval pacing per (tenant, resource) and
 * globally; BUSY when the wait would exceed the limit.
 *  - InMemoryGovernor: FIFO per key, single process (tests / fallback).
 *  - RedisGovernor: shared across gateway replicas; atomic Lua acquire over sorted-set leases (expired leases are
 *    reclaimed, so a crashed holder never leaks a slot) + pacing keys.
 *  - FallbackGovernor: Redis first; if Redis is unreachable the in-memory governor keeps the gateway available.
 */
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { realSleep, systemClock, type Clock, type Sleep } from './clock.js';
import { GatewayError } from './errors.js';

export interface GovernorLimits { concurrency: number; minIntervalMs: number }
export interface GovernorOptions {
  clock?: Clock;
  sleep?: Sleep;
  global?: Partial<GovernorLimits>;
  perResource?: Partial<GovernorLimits>;
  overrides?: Record<string, Partial<GovernorLimits>>;
  maxWaitMs?: number;
  pollMs?: number;
}
export interface Slot { release(): void | Promise<void> }
export interface ResourceGovernor {
  acquire(tenantId: string, resource: string, opts?: { maxWaitMs?: number }): Promise<Slot>;
  readonly backend: 'memory' | 'redis';
}

interface KeyState { active: number; lastStart: number; queue: number[] }

const busy = (resource: string, tenantId: string, waited: number, maxWait: number) =>
  new GatewayError('BUSY', `resource '${resource}' busy for tenant ${tenantId} (waited ${waited}ms, limit ${maxWait}ms)`, 'retry later or reduce parallelism');

abstract class BaseGovernor {
  protected readonly clock: Clock;
  protected readonly sleep: Sleep;
  protected readonly global: GovernorLimits;
  protected readonly perResource: GovernorLimits;
  protected readonly overrides: Record<string, Partial<GovernorLimits>>;
  protected readonly maxWaitMs: number;
  protected readonly pollMs: number;
  constructor(opts: GovernorOptions) {
    this.clock = opts.clock ?? systemClock;
    this.sleep = opts.sleep ?? realSleep;
    this.global = { concurrency: 16, minIntervalMs: 0, ...(opts.global ?? {}) };
    this.perResource = { concurrency: 2, minIntervalMs: 0, ...(opts.perResource ?? {}) };
    this.overrides = opts.overrides ?? {};
    this.maxWaitMs = opts.maxWaitMs ?? 10_000;
    this.pollMs = opts.pollMs ?? 10;
  }
  limitsFor(resource: string): GovernorLimits { return { ...this.perResource, ...(this.overrides[resource] ?? {}) }; }
}

export class InMemoryGovernor extends BaseGovernor implements ResourceGovernor {
  readonly backend = 'memory' as const;
  private keys = new Map<string, KeyState>();
  private g: KeyState = { active: 0, lastStart: -Infinity, queue: [] };
  private ticket = 0;

  constructor(opts: GovernorOptions = {}) { super(opts); }

  private state(key: string): KeyState {
    let s = this.keys.get(key);
    if (!s) { s = { active: 0, lastStart: -Infinity, queue: [] }; this.keys.set(key, s); }
    return s;
  }

  async acquire(tenantId: string, resource: string, opts: { maxWaitMs?: number } = {}): Promise<Slot> {
    const key = `${tenantId}\u0000${resource}`;
    const lim = this.limitsFor(resource);
    const st = this.state(key);
    const maxWait = opts.maxWaitMs ?? this.maxWaitMs;
    const me = ++this.ticket;
    st.queue.push(me);
    this.g.queue.push(me);
    const start = this.clock.now().getTime();
    const leave = () => {
      st.queue.splice(st.queue.indexOf(me), 1);
      this.g.queue.splice(this.g.queue.indexOf(me), 1);
    };
    for (;;) {
      const now = this.clock.now().getTime();
      const myTurn = st.queue[0] === me;
      const slotFree = st.active < lim.concurrency && this.g.active < this.global.concurrency;
      const paceWait = Math.max(st.lastStart + lim.minIntervalMs - now, this.g.lastStart + this.global.minIntervalMs - now, 0);
      if (myTurn && slotFree && paceWait === 0) {
        leave();
        st.active++; this.g.active++;
        st.lastStart = now; this.g.lastStart = now;
        let released = false;
        return { release: () => { if (released) return; released = true; st.active--; this.g.active--; } };
      }
      const waited = now - start;
      const nextWait = myTurn && slotFree ? paceWait : this.pollMs;
      if (waited + nextWait > maxWait) { leave(); throw busy(resource, tenantId, waited, maxWait); }
      await this.sleep(Math.max(1, nextWait));
    }
  }

  stats() {
    return {
      global: { active: this.g.active, waiting: this.g.queue.length },
      resources: [...this.keys.entries()].map(([key, s]) => ({ key: key.replace('\u0000', '/'), active: s.active, waiting: s.queue.length })),
    };
  }
}

/**
 * KEYS: 1 per-key lease zset, 2 global lease zset, 3 per-key pace key, 4 global pace key
 * ARGV: now, leaseMs, token, limit, glimit, minInterval, gMinInterval
 * Returns {1, 0} on acquire, {0, waitMs} when pacing, {0, -1} when no slot.
 */
const ACQUIRE_LUA = `
local now = tonumber(ARGV[1]); local lease = tonumber(ARGV[2]); local token = ARGV[3]
local limit = tonumber(ARGV[4]); local glimit = tonumber(ARGV[5])
local minI = tonumber(ARGV[6]); local gminI = tonumber(ARGV[7])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= limit or redis.call('ZCARD', KEYS[2]) >= glimit then return {0, -1} end
local wait = 0
local last = redis.call('GET', KEYS[3])
if last and minI > 0 and (now - tonumber(last)) < minI then wait = minI - (now - tonumber(last)) end
local glast = redis.call('GET', KEYS[4])
if glast and gminI > 0 and (now - tonumber(glast)) < gminI then wait = math.max(wait, gminI - (now - tonumber(glast))) end
if wait > 0 then return {0, wait} end
redis.call('ZADD', KEYS[1], now + lease, token)
redis.call('ZADD', KEYS[2], now + lease, token)
redis.call('PEXPIRE', KEYS[1], lease * 2)
redis.call('PEXPIRE', KEYS[2], lease * 2)
redis.call('SET', KEYS[3], now, 'PX', math.max(minI, 1000) * 2)
redis.call('SET', KEYS[4], now, 'PX', math.max(gminI, 1000) * 2)
return {1, 0}
`;

export class RedisGovernor extends BaseGovernor implements ResourceGovernor {
  readonly backend = 'redis' as const;
  constructor(private readonly redis: Redis, opts: GovernorOptions & { prefix?: string; leaseMs?: number } = {}) {
    super(opts);
    this.prefix = opts.prefix ?? 'msn:tools:gov';
    this.leaseMs = opts.leaseMs ?? 120_000;
  }
  private readonly prefix: string;
  private readonly leaseMs: number;

  async acquire(tenantId: string, resource: string, opts: { maxWaitMs?: number } = {}): Promise<Slot> {
    const lim = this.limitsFor(resource);
    const maxWait = opts.maxWaitMs ?? this.maxWaitMs;
    const token = randomUUID();
    const k = `${this.prefix}:{${tenantId}}:${resource}`;
    const gk = `${this.prefix}:global`;
    const keys = [`${k}:slots`, `${gk}:slots`, `${k}:pace`, `${gk}:pace`];
    const start = this.clock.now().getTime();
    for (;;) {
      const now = this.clock.now().getTime();
      const r = (await this.redis.eval(ACQUIRE_LUA, 4, ...keys, now, this.leaseMs, token, lim.concurrency, this.global.concurrency, lim.minIntervalMs, this.global.minIntervalMs)) as [number, number];
      if (Number(r[0]) === 1) {
        let released = false;
        return {
          release: async () => {
            if (released) return;
            released = true;
            await this.redis.zrem(keys[0]!, token).catch(() => undefined);
            await this.redis.zrem(keys[1]!, token).catch(() => undefined);
          },
        };
      }
      const waited = now - start;
      const nextWait = Number(r[1]) > 0 ? Number(r[1]) : this.pollMs;
      if (waited + nextWait > maxWait) throw busy(resource, tenantId, waited, maxWait);
      await this.sleep(Math.max(1, nextWait));
    }
  }
}

/** Redis first, in-memory when Redis is unavailable (connection errors only; BUSY is propagated). */
export class FallbackGovernor implements ResourceGovernor {
  constructor(private readonly primary: ResourceGovernor, private readonly fallback: ResourceGovernor, private readonly onFallback?: (e: unknown) => void) {}
  get backend() { return this.primary.backend; }
  async acquire(tenantId: string, resource: string, opts?: { maxWaitMs?: number }): Promise<Slot> {
    try {
      return await this.primary.acquire(tenantId, resource, opts);
    } catch (e) {
      if (e instanceof GatewayError) throw e;
      this.onFallback?.(e);
      return this.fallback.acquire(tenantId, resource, opts);
    }
  }
}
