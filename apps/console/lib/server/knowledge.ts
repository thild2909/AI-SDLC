/**
 * Typed client for the AI service learning API (`/v1/learning*`, Python msn_ai, FastAPI): learning records (memory
 * units of the learning domain), scope promotion, proposals to Loop C and the before/after effectiveness view.
 * Same transport as lib/server/ai.ts (MSN_AI_URL + healthz probe, the caller's own bearer token): the AI service
 * enforces RBAC (reads member+, promote-scope / to-loop-c lead|admin). Learning content is untrusted data: render as text.
 * Knowledge items / sources / catalog go through the platform (tRPC `knowledge.*`), not through this file.
 */
import { readEnv } from '../env';
import { normalizeCandidate, normalizeCandidates, normalizeEffectiveness, normalizeReports, type LoopCCandidate, type MemoryEffect } from '../learning';
import { AiHttpError, AiNotConnectedError, aiConnection } from './ai';
import { bearer } from './session';

/** Promotion targets accepted by the AI service (msn_ai.learning.http PromoteScopeBody.to_scope): scope only widens. */
export const LEARNING_SCOPES = ['tenant', 'global_msn'] as const;
export type LearningScope = (typeof LEARNING_SCOPES)[number];

/** Loose by design: the AI service owns the record shape (msn_ai.learning.LearningRecord, camelCase JSON). */
export interface LearningRecord {
  memoryId: string; version?: number; subject?: string; title?: string; lesson?: string; kind?: string; domain?: string; sdlcDomain?: string | null;
  scope?: string; projectId?: string | null; applicableRoles?: string[]; lifecycleStatus?: string; status?: string; trustLevel?: string;
  createdAt?: string; validFrom?: string; updatedAt?: string; [k: string]: unknown;
}
/** One learning's before/after effect (AI `MemoryEffect`: aggregated over roles, per-role rows in `byRole`). */
export type LearningEffectiveness = MemoryEffect;
export interface LearningQuery { role?: string; projectId?: string; status?: string; q?: string; limit?: number }

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const c = await aiConnection();
  if (c.state !== 'connected') throw new AiNotConnectedError(c);
  const auth = await bearer();
  const r = await fetch(`${c.url}${path}`, {
    ...init, cache: 'no-store', signal: AbortSignal.timeout(readEnv().MSN_UPSTREAM_TIMEOUT_MS),
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}), ...(init.headers ?? {}) },
  });
  if (!r.ok) {
    const j = (await r.json().catch(() => null)) as { detail?: unknown } | null;
    const detail = typeof j?.detail === 'string' ? j.detail : Array.isArray(j?.detail) ? 'invalid request' : '';
    throw new AiHttpError(r.status, detail, path);
  }
  return (await r.json()) as T;
}

const qs = (q: Record<string, string | number | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};
const enc = encodeURIComponent;
/** `{items: [...]}` or a bare array — both accepted while the AI API settles. */
const items = <T>(r: { items?: T[] } | T[]): T[] => (Array.isArray(r) ? r : r.items ?? []);

export const learningApi = {
  list: async (q: LearningQuery = {}) => items(await call<{ items?: LearningRecord[] } | LearningRecord[]>(`/v1/learning${qs({ role: q.role, projectId: q.projectId, status: q.status, q: q.q, limit: q.limit })}`)),
  get: (memoryId: string) => call<LearningRecord>(`/v1/learning/${enc(memoryId)}`),
  promoteScope: (memoryId: string, scope: LearningScope, reason: string) =>
    call<LearningRecord>(`/v1/learning/${enc(memoryId)}:promote-scope`, { method: 'POST', body: JSON.stringify({ toScope: scope, reason }) }),
  // ToLoopCBody has no reason field (extra=forbid): the reason is a UI confirmation only, the AI service audits the caller.
  toLoopC: (memoryId: string, _reason: string) => call<Record<string, unknown>>(`/v1/learning/${enc(memoryId)}:to-loop-c`, { method: 'POST', body: JSON.stringify({}) }),
  /** `minInjections` filters out learnings injected fewer times (service default 1). */
  effectiveness: async (minInjections?: number): Promise<LearningEffectiveness[]> =>
    normalizeEffectiveness(await call<unknown>(`/v1/learning/effectiveness${qs({ minInjections })}`)),
};

/**
 * Loop C admin (`/v1/loop-c/*`, msn_ai.evaluation.admin; owner/admin role, tenant from the credential). LoopC keeps every
 * invariant (shadow → held-out pass → owner approval, not the proposer; non-stale base version): a refused step is a
 * 409 `LOOP_C_REFUSED` whose detail is shown as is.
 */
export const loopCApi = {
  list: async (target?: string): Promise<LoopCCandidate[]> => normalizeCandidates(await call<unknown>(`/v1/loop-c/candidates${qs({ target })}`)),
  get: async (candidateId: string): Promise<LoopCCandidate | null> => normalizeCandidate(await call<unknown>(`/v1/loop-c/candidates/${enc(candidateId)}`)),
  approve: (candidateId: string, approved: boolean, note: string) =>
    call<Record<string, unknown>>(`/v1/loop-c/candidates/${enc(candidateId)}:approve`, { method: 'POST', body: JSON.stringify({ approved, note }) }),
  adopt: (candidateId: string) => call<Record<string, unknown>>(`/v1/loop-c/candidates/${enc(candidateId)}:adopt`, { method: 'POST', body: '{}' }),
  rollback: (target: string) => call<Record<string, unknown>>('/v1/loop-c/rollback', { method: 'POST', body: JSON.stringify({ target }) }),
};

/**
 * Benchmark reports (evaluation.benchmark_reports, msn_ai.evaluation.report.BenchmarkReport). The HTTP read API is
 * being added to the AI service; the first base path that answers (not 404/405) wins, so the console follows either
 * naming. `null` = no reports API in this AI service build (the page says so instead of showing an empty list).
 */
export const BENCHMARK_REPORT_PATHS = ['/v1/benchmarks/reports', '/v1/evaluation/reports', '/v1/bench/reports'] as const;
async function firstAnswering<T>(paths: readonly string[], suffix: string): Promise<T | null> {
  for (const p of paths) {
    try { return await call<T>(`${p}${suffix}`); } catch (e) {
      if (e instanceof AiHttpError && (e.status === 404 || e.status === 405)) continue;
      throw e;
    }
  }
  return null;
}
export const benchmarkApi = {
  list: async (q: { config?: string; limit?: number } = {}) => {
    const r = await firstAnswering<unknown>(BENCHMARK_REPORT_PATHS, qs({ config: q.config, limit: q.limit }));
    return r === null ? null : normalizeReports(r);
  },
  /** Full report JSON (shape owned by the AI service; normalised by lib/learning at render time). */
  get: (reportId: string) => firstAnswering<Record<string, unknown>>(BENCHMARK_REPORT_PATHS, `/${enc(reportId)}`),
};
