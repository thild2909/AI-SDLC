/** Server-side reads for the Settings pages (provider registry, service health). Server-only. */
import { readEnv } from '../env';
import { decodeTrpc, type ProcResult } from '../settings-trpc';
import { ProviderListSchema, type ProviderView } from '../settings-providers';
import { bearer } from './session';

export type ProvidersState =
  | { state: 'available'; items: ProviderView[] }
  | { state: 'pending'; reason: string }
  | { state: 'error'; code: string; message: string };

/** contextModels.providers.list from the platform; `pending` until the Context & Models backend ships it. */
export async function loadProviders(): Promise<ProvidersState> {
  const env = readEnv();
  const auth = await bearer();
  let r: ProcResult<unknown>;
  try {
    const res = await fetch(`${env.MSN_PLATFORM_URL}/trpc/contextModels.providers.list?input=${encodeURIComponent(JSON.stringify({ json: null }))}`, {
      headers: { accept: 'application/json', ...(auth ? { authorization: auth } : {}) }, cache: 'no-store', signal: AbortSignal.timeout(env.MSN_UPSTREAM_TIMEOUT_MS),
    });
    r = decodeTrpc(res.status, await res.json().catch(() => null));
  } catch (e) {
    return { state: 'error', code: 'NETWORK', message: e instanceof Error && e.name === 'TimeoutError' ? 'platform timed out' : 'platform unreachable' };
  }
  if (!r.ok) return r.unavailable ? { state: 'pending', reason: r.message } : { state: 'error', code: r.code, message: r.message };
  const parsed = ProviderListSchema.safeParse(r.data);
  return parsed.success ? { state: 'available', items: parsed.data } : { state: 'error', code: 'BAD_RESPONSE', message: 'unexpected provider list shape from the platform' };
}

export interface Probe { name: string; url: string | null; ok: boolean | null; detail: string; latencyMs: number | null }

/** GET <base>/healthz with a short timeout. `url: null` = not configured. */
export async function probe(name: string, base: string | null | undefined, path = '/healthz'): Promise<Probe> {
  if (!base) return { name, url: null, ok: null, detail: 'not configured', latencyMs: null };
  const started = Date.now();
  try {
    const res = await fetch(`${base}${path}`, { cache: 'no-store', signal: AbortSignal.timeout(3_000) });
    return { name, url: base, ok: res.ok, detail: `HTTP ${res.status}`, latencyMs: Date.now() - started };
  } catch (e) {
    return { name, url: base, ok: false, detail: e instanceof Error && e.name === 'TimeoutError' ? 'timed out' : 'unreachable', latencyMs: Date.now() - started };
  }
}
