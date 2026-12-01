/**
 * Typed client STUB for the Python AI service's memory admin API (docs/07, docs/08 §9 `/v1/memory*`).
 * The AI service currently exposes gRPC only (no HTTP memory endpoints and no platform proxy contract), so every call
 * resolves to a `not_connected` / `not_configured` state unless `MSN_AI_URL` is set AND `<MSN_AI_URL>/healthz` answers.
 * Memory content is untrusted data: callers render it as text only.
 */
import { readEnv } from '../env';
import { bearer } from './session';

export const MEMORY_FORMS = ['working', 'episodic', 'semantic', 'procedural', 'decision'] as const;
export const MEMORY_STATUSES = ['candidate', 'approved', 'deprecated', 'superseded', 'rejected', 'forgotten'] as const;
export interface MemorySummary {
  memoryId: string; version: number; subject: string; domain: string; form: (typeof MEMORY_FORMS)[number] | string;
  lifecycleStatus: (typeof MEMORY_STATUSES)[number] | string; trustLevel: string; scope: string; projectId: string | null;
  validFrom: string; validUntil: string | null; usage: { injected: number; helpful: number; wrong: number } | null;
}
export interface MemorySearchQuery { q?: string; domain?: string; status?: string; projectId?: string; limit?: number }
export interface MemoryMetrics { precisionAtK: number | null; accuracy: number | null; staleness: number | null; utility: number | null; isolationViolations: number | null }

export type AiConnection =
  | { state: 'not_configured'; reason: string }
  | { state: 'not_connected'; url: string; reason: string }
  | { state: 'connected'; url: string };

export class AiNotConnectedError extends Error {
  constructor(readonly connection: Exclude<AiConnection, { state: 'connected' }>) { super(`AI service ${connection.state}: ${connection.reason}`); }
}

export async function aiConnection(timeoutMs = 1500): Promise<AiConnection> {
  const url = readEnv().MSN_AI_URL;
  if (!url) return { state: 'not_configured', reason: 'MSN_AI_URL is not set' };
  try {
    const r = await fetch(`${url}/healthz`, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    return r.ok ? { state: 'connected', url } : { state: 'not_connected', url, reason: `healthz answered HTTP ${r.status}` };
  } catch (e) {
    return { state: 'not_connected', url, reason: e instanceof Error ? e.message : String(e) };
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const c = await aiConnection();
  if (c.state !== 'connected') throw new AiNotConnectedError(c);
  const auth = await bearer();
  const r = await fetch(`${c.url}${path}`, { ...init, cache: 'no-store', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}), ...(init.headers ?? {}) }, signal: AbortSignal.timeout(readEnv().MSN_UPSTREAM_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`AI service ${path}: HTTP ${r.status}`);
  return (await r.json()) as T;
}

const qs = (q: Record<string, string | number | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

/** Memory admin operations (stubbed transport; shapes follow docs/08 §9). */
export const memoryApi = {
  search: (q: MemorySearchQuery) => call<{ items: MemorySummary[]; nextCursor: string | null }>(`/v1/memory${qs({ q: q.q, domain: q.domain, status: q.status, projectId: q.projectId, limit: q.limit })}`),
  explain: (memoryId: string) => call<{ memory: MemorySummary & { text: string }; provenance: unknown[]; transitions: unknown[] }>(`/v1/memory/${encodeURIComponent(memoryId)}:explain`),
  transition: (memoryId: string, to: string, reason: string) => call<MemorySummary>(`/v1/memory/${encodeURIComponent(memoryId)}:transition`, { method: 'POST', body: JSON.stringify({ to, reason }) }),
  forget: (ids: string[], reason: 'erasure' | 'rejection' | 'expiry') => call<{ forgotten: number }>('/v1/memory:forget', { method: 'POST', body: JSON.stringify({ ids, reason, hard: reason === 'erasure' }) }),
  metrics: () => call<MemoryMetrics>('/v1/memory/metrics'),
};
