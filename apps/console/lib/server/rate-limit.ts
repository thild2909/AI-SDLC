/**
 * In-process fixed-window limiter for the public sign-in routes (per console replica). The platform additionally limits
 * per (tenant, e-mail) and per tenant and locks accounts after repeated failures; this layer adds the per-client-IP
 * limit the platform cannot apply (it only sees the console server's address).
 */
export class FixedWindowLimiter {
  private readonly m = new Map<string, { start: number; n: number }>();
  constructor(private readonly limit: number, private readonly windowMs: number, private readonly now = () => Date.now()) {}
  hit(key: string): boolean {
    const t = this.now();
    const e = this.m.get(key);
    if (!e || t - e.start >= this.windowMs) {
      this.m.set(key, { start: t, n: 1 });
      if (this.m.size > 20_000) for (const [k, v] of this.m) if (t - v.start >= this.windowMs) this.m.delete(k);
      return true;
    }
    e.n += 1;
    return e.n <= this.limit;
  }
}

/**
 * Client address for rate limiting. `x-forwarded-for` is only trustworthy behind a proxy that sets it (set
 * MSN_TRUST_PROXY=1 there); otherwise all requests share the bucket of the direct peer, which is still bounded.
 */
export function clientKey(headers: Headers): string {
  if (process.env.MSN_TRUST_PROXY === '1') {
    const xff = headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    if (xff) return xff;
  }
  return headers.get('x-real-ip') ?? 'direct';
}

/** 20 sign-in / reset submissions per minute per client. */
export const signInLimiter = new FixedWindowLimiter(20, 60_000);

/** Workspace assistant: 20 messages per minute and 300 per hour per user (each message runs an agent loop). */
export const chatMinuteLimiter = new FixedWindowLimiter(20, 60_000);
export const chatHourLimiter = new FixedWindowLimiter(300, 3_600_000);
