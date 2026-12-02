/**
 * Server-side client of the platform monitoring REST API (/v1/incidents, /v1/monitoring/*) for server components and
 * the incident action route. Authorises with the caller's own session token; errors carry a tRPC-like `data.code`
 * so lib/errors `describeError` / `settle` render them like every other platform error.
 */
import { readEnv } from '../env';
import type { IncidentDetail, IncidentRow, MonitoringSummary, Page, Signal } from '../monitoring';
import { bearer } from './session';

const CODES: Record<number, string> = { 400: 'BAD_REQUEST', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'CONFLICT', 422: 'UNPROCESSABLE_CONTENT', 429: 'TOO_MANY_REQUESTS', 503: 'SERVICE_UNAVAILABLE', 504: 'TIMEOUT' };

export class PlatformRestError extends Error {
  readonly data: { code: string; httpStatus: number; msnCode: string | null };
  constructor(status: number, message: string, msnCode: string | null) {
    super(message);
    this.data = { code: CODES[status] ?? (status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'BAD_REQUEST'), httpStatus: status, msnCode };
  }
}

export async function platformRest<T>(path: string, init: { method?: 'GET' | 'POST'; body?: unknown } = {}): Promise<T> {
  const env = readEnv();
  const auth = await bearer();
  const res = await fetch(`${env.MSN_PLATFORM_URL}${path}`, {
    method: init.method ?? 'GET', cache: 'no-store', signal: AbortSignal.timeout(env.MSN_UPSTREAM_TIMEOUT_MS),
    headers: { accept: 'application/json', ...(auth ? { authorization: auth } : {}), ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  let json: unknown = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
  if (!res.ok) {
    const p = (json ?? {}) as { detail?: string; title?: string; code?: string; reason?: string };
    throw new PlatformRestError(res.status, p.detail ?? p.title ?? `platform answered ${res.status}`, p.reason ?? p.code ?? null);
  }
  return json as T;
}

const qs = (q: Record<string, string | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : '';
};

export const monitoringApi = {
  summary: (projectId?: string) => platformRest<MonitoringSummary>(`/v1/monitoring/summary${qs({ projectId })}`),
  incidents: (q: { projectId?: string; environmentId?: string; status?: string; severity?: string; active?: string; cursor?: string; limit?: string }) => platformRest<Page<IncidentRow>>(`/v1/incidents${qs(q)}`),
  incident: (id: string) => platformRest<IncidentDetail>(`/v1/incidents/${encodeURIComponent(id)}`),
  signals: (q: { projectId?: string; environmentId?: string; incidentId?: string; limit?: string }) => platformRest<Page<Signal>>(`/v1/monitoring/signals${qs(q)}`),
};
