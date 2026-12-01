/**
 * Per-backend circuit breaker (Agent Reach AR3): pause duration by error code, exponential growth on repeated
 * failures, half-open single probe after the pause, and fingerprint invalidation (a changed environment — new
 * version/config — clears the pause immediately).
 */
import { systemClock, type Clock } from './clock.js';
import type { ErrorCode } from './errors.js';

export const DEFAULT_PAUSE_MS: Readonly<Partial<Record<ErrorCode, number>>> = {
  TIMEOUT: 60_000,
  UPSTREAM_BROKEN: 120_000,
  UPSTREAM_TRANSIENT: 30_000,
  RATE_LIMITED: 300_000,
  PLATFORM_BLOCKED: 600_000,
  INTERNAL: 60_000,
};

export type BreakerStatus = 'closed' | 'open' | 'half_open';

interface Entry { status: 'open' | 'half_open'; until: number; code: ErrorCode; fingerprint: string; consecutive: number; probeInFlight: boolean }

export interface BreakerDecision { allowed: boolean; probe: boolean; status: BreakerStatus; reason?: string; until?: string }

export interface CircuitBreakerOptions {
  clock?: Clock;
  pauseMs?: Partial<Record<ErrorCode, number>>;
  maxPauseMs?: number;
}

export class CircuitBreaker {
  private entries = new Map<string, Entry>();
  private readonly clock: Clock;
  private readonly pauseMs: Partial<Record<ErrorCode, number>>;
  private readonly maxPauseMs: number;

  constructor(opts: CircuitBreakerOptions = {}) {
    this.clock = opts.clock ?? systemClock;
    this.pauseMs = { ...DEFAULT_PAUSE_MS, ...(opts.pauseMs ?? {}) };
    this.maxPauseMs = opts.maxPauseMs ?? 30 * 60_000;
  }

  /** Does this error code pause the backend? (Final semantic errors such as NOT_FOUND say nothing about health.) */
  pauses(code: ErrorCode): boolean { return this.pauseMs[code] !== undefined; }

  status(backendId: string, fingerprint: string): BreakerStatus {
    const e = this.entries.get(backendId);
    if (!e || e.fingerprint !== fingerprint) return 'closed';
    if (e.status === 'open' && this.clock.now().getTime() >= e.until) return 'half_open';
    return e.status;
  }

  /** Ask permission to call. In half-open state exactly one probe is admitted at a time. */
  acquire(backendId: string, fingerprint: string): BreakerDecision {
    const e = this.entries.get(backendId);
    if (!e) return { allowed: true, probe: false, status: 'closed' };
    if (e.fingerprint !== fingerprint) {
      this.entries.delete(backendId); // environment changed ⇒ the old pause is no longer evidence
      return { allowed: true, probe: false, status: 'closed', reason: 'fingerprint changed; pause invalidated' };
    }
    const now = this.clock.now().getTime();
    if (e.status === 'open' && now < e.until) {
      return { allowed: false, probe: false, status: 'open', reason: `paused after ${e.code}`, until: new Date(e.until).toISOString() };
    }
    e.status = 'half_open';
    if (e.probeInFlight) return { allowed: false, probe: false, status: 'half_open', reason: 'half-open probe already in flight' };
    e.probeInFlight = true;
    return { allowed: true, probe: true, status: 'half_open' };
  }

  /** Release a probe slot without a verdict (e.g. the call was never made). */
  cancelProbe(backendId: string): void {
    const e = this.entries.get(backendId);
    if (e) e.probeInFlight = false;
  }

  /** The backend answered (success or a non-pausing semantic error) ⇒ close. */
  onSuccess(backendId: string): void { this.entries.delete(backendId); }

  onFailure(backendId: string, code: ErrorCode, fingerprint: string): void {
    const base = this.pauseMs[code];
    if (base === undefined) { this.onSuccess(backendId); return; }
    const prev = this.entries.get(backendId);
    const consecutive = prev && prev.fingerprint === fingerprint ? prev.consecutive + 1 : 1;
    const duration = Math.min(base * 2 ** (consecutive - 1), this.maxPauseMs);
    this.entries.set(backendId, { status: 'open', until: this.clock.now().getTime() + duration, code, fingerprint, consecutive, probeInFlight: false });
  }

  snapshot(): { backendId: string; status: BreakerStatus; code: ErrorCode; until: string; consecutive: number }[] {
    return [...this.entries.entries()].map(([backendId, e]) => ({
      backendId, status: this.status(backendId, e.fingerprint), code: e.code, until: new Date(e.until).toISOString(), consecutive: e.consecutive,
    }));
  }
}
