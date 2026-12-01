/** Fake backends + deterministic test helpers (no network). */
import type { Clock } from '../core/clock.js';
import { GatewayError, type ErrorCode } from '../core/errors.js';
import type { BackendInvocationContext, ToolBackend } from '../core/types.js';

export type FakeStep = unknown[] | { error: ErrorCode; message?: string } | { hang: true } | { throw: unknown };

/** Scripted backend: each invoke() consumes the next step (the last step repeats). Records every call. */
export class FakeBackend implements ToolBackend {
  readonly calls: { args: Record<string, unknown>; ctx: BackendInvocationContext }[] = [];
  private i = 0;
  liveTestResult: unknown[] | Error = [{ ok: true }];
  fp: string;
  liveTest?: () => Promise<unknown[]>;
  constructor(readonly id: string, private steps: FakeStep[], opts: { fingerprint?: string; liveTest?: boolean } = {}) {
    this.fp = opts.fingerprint ?? `${id}@1`;
    if (opts.liveTest !== false) {
      this.liveTest = async () => {
        if (this.liveTestResult instanceof Error) throw this.liveTestResult;
        return this.liveTestResult;
      };
    }
  }
  setSteps(steps: FakeStep[]) { this.steps = steps; this.i = 0; }
  fingerprint(): string { return this.fp; }
  async invoke(args: Record<string, unknown>, ctx: BackendInvocationContext): Promise<unknown[]> {
    this.calls.push({ args, ctx });
    const step = this.steps[Math.min(this.i++, this.steps.length - 1)];
    if (step === undefined) return [];
    if (Array.isArray(step)) return step;
    if ('hang' in step) return new Promise<unknown[]>((_, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('aborted'))));
    if ('throw' in step) throw step.throw;
    throw new GatewayError(step.error, step.message ?? `${this.id} failed with ${step.error}`);
  }
}

/** Manually advanced clock + sleep that advances it — makes backoff/pacing/deadlines deterministic. */
export class ManualClock implements Clock {
  private t: number;
  readonly sleeps: number[] = [];
  constructor(start = '2026-12-01T00:00:00Z') { this.t = new Date(start).getTime(); }
  now(): Date { return new Date(this.t); }
  advance(ms: number): void { this.t += ms; }
  sleep = async (ms: number): Promise<void> => { this.sleeps.push(ms); this.t += ms; };
}

/** fetch mock: route table of (method, url-regex) → response factory; records calls. */
export interface MockRoute { method?: string; url: RegExp; respond: (req: { url: string; method: string; headers: Headers; body: string | undefined }) => Response | Promise<Response> }
export function mockFetch(routes: MockRoute[]) {
  const calls: { url: string; method: string; headers: Headers; body: string | undefined }[] = [];
  const fn = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const method = (init.method ?? 'GET').toUpperCase();
    const req = { url, method, headers: new Headers(init.headers), body: typeof init.body === 'string' ? init.body : undefined };
    calls.push(req);
    const r = routes.find((x) => (!x.method || x.method === method) && x.url.test(url));
    if (!r) return new Response(JSON.stringify({ message: `no mock for ${method} ${url}` }), { status: 404 });
    return r.respond(req);
  };
  return { fetch: fn, calls };
}
export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
