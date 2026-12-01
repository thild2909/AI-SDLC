/**
 * Minimal untyped tRPC v11 (superjson, non-batched) call for procedures that are agreed by contract but may not be in
 * the platform's AppRouter yet (contextModels.providers.*). When they ship, the UI works without a code change; a
 * missing procedure is reported as `unavailable` instead of an error.
 */
export type ProcResult<T> = { ok: true; data: T } | { ok: false; unavailable: boolean; code: string; message: string; status: number | null };

interface TrpcEnvelope { result?: { data?: { json?: unknown } }; error?: { json?: { message?: string; data?: { code?: string; httpStatus?: number } } } }

export function decodeTrpc<T>(status: number, body: unknown): ProcResult<T> {
  const env = (body ?? {}) as TrpcEnvelope;
  if (env.result) return { ok: true, data: env.result.data?.json as T };
  const err = env.error?.json;
  const code = err?.data?.code ?? (status === 404 ? 'NOT_FOUND' : 'INTERNAL_SERVER_ERROR');
  const message = err?.message ?? `HTTP ${status}`;
  // tRPC answers an unknown path with NOT_FOUND "No procedure found on path …"
  const unavailable = code === 'NOT_FOUND' && /no procedure|procedure.*not found/i.test(message);
  return { ok: false, unavailable, code, message, status };
}

/** Browser-side call through the console's `/api/trpc` proxy (adds the session token server-side). */
export async function callProcedure<T>(path: string, input: unknown, kind: 'query' | 'mutation'): Promise<ProcResult<T>> {
  const body = JSON.stringify({ json: input ?? null });
  const res = kind === 'query'
    ? await fetch(`/api/trpc/${path}?input=${encodeURIComponent(body)}`, { headers: { accept: 'application/json' } })
    : await fetch(`/api/trpc/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  return decodeTrpc<T>(res.status, await res.json().catch(() => null));
}
