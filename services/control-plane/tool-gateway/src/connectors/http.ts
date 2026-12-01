/**
 * HTTP plumbing shared by connectors: injectable fetch (tests use mocks, never the network), optional egress check
 * through the guard (fail-closed), abort signal / timeout, and HTTP status → ErrorCode mapping.
 */
import { lookup } from 'node:dns/promises';
import { GatewayError, type ErrorCode } from '../core/errors.js';
import type { EgressChecker } from '../core/ports.js';

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

/** Request options for HttpClient.json: `body` objects are JSON-encoded. */
export interface JsonInit { method?: string; headers?: Record<string, string>; body?: unknown; signal?: AbortSignal; skipEgress?: boolean }

export interface HttpOptions {
  fetch?: FetchFn;
  egress?: EgressChecker;
  /** Resolve hostnames for DNS pinning checks in the guard (default: node dns). */
  resolve?: (host: string) => Promise<string[]>;
  userAgent?: string;
}

export const defaultResolve = async (host: string): Promise<string[]> => {
  try { return (await lookup(host, { all: true })).map((a) => a.address); } catch { return []; }
};

/** Map an HTTP status to the gateway taxonomy. `apiSemantics=false` (web pages): 401 → NEED_LOGIN, 403 → PLATFORM_BLOCKED. */
export function statusToCode(status: number, opts: { apiSemantics?: boolean; rateLimited?: boolean } = {}): ErrorCode {
  const api = opts.apiSemantics ?? true;
  if (status === 401) return api ? 'PERMISSION_DENIED' : 'NEED_LOGIN';
  if (status === 403) return opts.rateLimited ? 'RATE_LIMITED' : api ? 'PERMISSION_DENIED' : 'PLATFORM_BLOCKED';
  if (status === 404 || status === 410) return 'NOT_FOUND';
  if (status === 409) return 'CONFLICT';
  if (status === 400 || status === 422) return 'BAD_INPUT';
  if (status === 429) return 'RATE_LIMITED';
  if (status === 408 || status === 504) return 'TIMEOUT';
  if (status === 502 || status === 503) return 'UPSTREAM_TRANSIENT';
  if (status >= 500) return 'UPSTREAM_BROKEN';
  return 'INTERNAL';
}

export class HttpClient {
  private readonly fetchFn: FetchFn;
  private readonly resolve: (host: string) => Promise<string[]>;
  constructor(private readonly opts: HttpOptions = {}) {
    this.fetchFn = opts.fetch ?? ((u, i) => fetch(u, i));
    this.resolve = opts.resolve ?? defaultResolve;
  }

  /** Egress check through the guard. No checker configured ⇒ allowed (connectors with fixed API hosts). */
  async checkEgress(method: string, url: string): Promise<void> {
    if (!this.opts.egress) return;
    let u: URL;
    try { u = new URL(url); } catch { throw new GatewayError('BAD_INPUT', `invalid URL '${url}'`); }
    let verdict;
    try {
      verdict = await this.opts.egress.check({ method, url, resolvedIps: await this.resolve(u.hostname) });
    } catch (e) {
      throw new GatewayError('POLICY_DENY', `egress check unavailable (fail-closed): ${(e as Error).message}`);
    }
    if (!verdict.allowed) throw new GatewayError('POLICY_DENY', `egress to ${u.host} denied: ${verdict.reason || 'not in allowlist'}`);
  }

  async request(url: string, init: RequestInit & { signal?: AbortSignal; skipEgress?: boolean } = {}): Promise<Response> {
    const method = (init.method ?? 'GET').toUpperCase();
    if (!init.skipEgress) await this.checkEgress(method, url);
    const headers = new Headers(init.headers);
    if (this.opts.userAgent && !headers.has('user-agent')) headers.set('user-agent', this.opts.userAgent);
    try {
      return await this.fetchFn(url, { ...init, method, headers });
    } catch (e) {
      const err = e as Error;
      if (err.name === 'AbortError' || err.name === 'TimeoutError' || init.signal?.aborted) throw new GatewayError('TIMEOUT', `request to ${new URL(url).host} aborted`);
      throw new GatewayError('UPSTREAM_TRANSIENT', `network error contacting ${new URL(url).host}: ${err.message}`);
    }
  }

  /** JSON request; non-2xx → classified GatewayError. 204 → null. */
  async json<T = unknown>(url: string, init: JsonInit = {}, map?: (res: Response, body: string) => GatewayError | undefined): Promise<T> {
    const headers = new Headers(init.headers);
    let body: string | undefined;
    if (init.body !== undefined && init.body !== null && typeof init.body !== 'string') {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(init.body);
    } else if (typeof init.body === 'string') body = init.body;
    if (!headers.has('accept')) headers.set('accept', 'application/json');
    const res = await this.request(url, {
      method: init.method ?? 'GET', headers, ...(body !== undefined ? { body } : {}), ...(init.signal ? { signal: init.signal } : {}), ...(init.skipEgress ? { skipEgress: true } : {}),
    });
    const text = await res.text();
    if (!res.ok) {
      const mapped = map?.(res, text);
      if (mapped) throw mapped;
      const rateLimited = res.headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(text);
      const code = statusToCode(res.status, { apiSemantics: true, rateLimited });
      throw new GatewayError(code, `${init.method ?? 'GET'} ${new URL(url).pathname} → HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    if (res.status === 204 || !text) return null as T;
    try { return JSON.parse(text) as T; } catch { throw new GatewayError('UPSTREAM_BROKEN', `invalid JSON from ${new URL(url).host}`); }
  }
}

export const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length ? v : undefined);
export const need = (args: Record<string, unknown>, k: string): string => {
  const v = args[k];
  if (typeof v !== 'string' || !v) throw new GatewayError('BAD_INPUT', `${k} is required`);
  return v;
};
