/** HTTP ports used by project deletion (work/project-purge.ts): harness-runner /v1/purge, preview-runner /v1/previews/purge. */
import { PlatformError } from '../common/errors.js';

async function post<T>(url: string, token: string | undefined, body: unknown, timeoutMs: number): Promise<T> {
  let r: Response;
  try {
    r = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) { throw new PlatformError('UPSTREAM_TRANSIENT', `${new URL(url).host} unreachable: ${(e as Error).message}`); }
  const text = await r.text();
  if (!r.ok) throw new PlatformError('UPSTREAM_BROKEN', `${new URL(url).pathname}: HTTP ${r.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

/** Derives the harness HTTP base from MSN_HARNESS_HTTP_URL / MSN_HARNESS_ADDR (null when disabled). */
export function harnessHttpBase(httpUrl: string, grpcAddr: string): string | null {
  if (httpUrl === 'off') return null;
  if (httpUrl) return httpUrl.replace(/\/+$/, '');
  const host = grpcAddr.replace(/^[a-z]+:\/\//, '').replace(/:\d+$/, '');
  return host ? `http://${host}:9464` : null;
}

export class HttpHarnessPurgeClient {
  constructor(private readonly base: string, private readonly token?: string, private readonly timeoutMs = 300_000) {}
  purge(tenantId: string, taskIds: string[], workItemIds: string[]) {
    return post<{ containers: number; workspaces: number; integrations: number; errors?: string[] }>(`${this.base}/v1/purge`, this.token, { tenantId, taskIds, workItemIds }, this.timeoutMs);
  }
}

export class HttpPreviewPurgeClient {
  constructor(private readonly base: string, private readonly token: string, private readonly timeoutMs = 120_000) {}
  purge(tenantId: string, changeSetIds: string[]) {
    return post<{ previews: number; containers: number }>(`${this.base.replace(/\/+$/, '')}/v1/previews/purge?${new URLSearchParams({ tenant: tenantId })}`, this.token, { changeSetIds }, this.timeoutMs);
  }
}
