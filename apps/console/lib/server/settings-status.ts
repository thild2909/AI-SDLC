/** Server-side reads for the Settings pages (provider registry, service health). Server-only. */
import { readEnv } from '../env';
import { decodeTrpc, type ProcResult } from '../settings-trpc';
import { ProviderListSchema, type ProviderView } from '../settings-providers';
import { gatewayConfigured } from './assistant-backend';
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

/** Where the Workspace assistant gets each provider's key (booleans + a label only; never the key). */
export interface KeyStatus { ok: boolean; source: string }
export async function assistantKeyStatus(): Promise<Record<'anthropic' | 'deepseek', KeyStatus>> {
  const env = process.env;
  const anthropic: KeyStatus = env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN
    ? { ok: true, source: env.ANTHROPIC_BASE_URL ? 'console environment (custom ANTHROPIC_BASE_URL)' : 'ANTHROPIC_API_KEY on the console server' }
    : { ok: false, source: 'no ANTHROPIC_API_KEY on the console server' };
  let deepseek: KeyStatus;
  if (env.DEEPSEEK_API_KEY?.trim()) deepseek = { ok: true, source: 'DEEPSEEK_API_KEY on the console server' };
  else if (!gatewayConfigured(env)) deepseek = { ok: false, source: 'no DEEPSEEK_API_KEY, and the console is not connected to the model gateway (MSN_MODEL_GATEWAY_URL / MSN_MODEL_GATEWAY_TOKEN)' };
  else {
    const p = await loadProviders();
    const stored = p.state === 'available' && p.items.some((x) => x.kind === 'deepseek' && x.enabled && x.hasCredential);
    deepseek = stored
      ? { ok: true, source: 'key stored under Settings → AI providers, used through the MSN model gateway' }
      : { ok: false, source: p.state === 'available' ? 'no DeepSeek key stored under Settings → AI providers' : 'could not read AI providers from the platform' };
  }
  return { anthropic, deepseek };
}
