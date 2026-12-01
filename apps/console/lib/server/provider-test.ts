/**
 * One-shot "Test connection" for an AI provider key typed in Settings (server-only). The key is used for a single
 * read-only call (list models) and then dropped: never stored, logged or returned. Admin-only (route handler).
 */
import Anthropic from '@anthropic-ai/sdk';
import { checkApiBase, providerSpec, type ProviderKind } from '../settings-providers';

export interface TestResult { ok: boolean; status: number | null; latencyMs: number; detail: string }

const TIMEOUT_MS = 10_000;

export async function testProvider(kind: ProviderKind, apiKey: string, apiBase?: string | null): Promise<TestResult> {
  const r = await runTest(kind, apiKey, apiBase);
  // Defence in depth: whatever a provider echoes back, the typed key never leaves this function.
  const key = apiKey.trim();
  return key.length >= 4 ? { ...r, detail: r.detail.split(key).join('[key]') } : r;
}

async function runTest(kind: ProviderKind, apiKey: string, apiBase?: string | null): Promise<TestResult> {
  const spec = providerSpec(kind);
  if (!spec) return fail(`unknown provider ${kind}`);
  if (spec.test === 'none') return fail('This provider is tested by the model gateway once the credential is saved (AWS SigV4).');
  if (spec.secret === 'apiKey' && !apiKey.trim()) return fail('Enter an API key to test.');
  const base = checkApiBase(kind, apiBase);
  if (!base.ok) return fail(base.error);
  const started = Date.now();
  try {
    switch (spec.test) {
      case 'anthropic': {
        // Official SDK; explicit key only (no env/profile fallback), no retries so a bad key fails fast.
        const client = new Anthropic({ apiKey: apiKey.trim(), authToken: null, baseURL: base.url, maxRetries: 0, timeout: TIMEOUT_MS });
        const page = await client.models.list({ limit: 5 });
        const ids = page.data.map((m) => m.id);
        return ok(200, started, `Key accepted. Models visible: ${ids.slice(0, 5).join(', ') || 'none'}`);
      }
      case 'openai-compatible': return await http(started, `${base.url}/models`, { authorization: `Bearer ${apiKey.trim()}` }, countModels);
      case 'openrouter': return await http(started, `${base.url}/key`, { authorization: `Bearer ${apiKey.trim()}` }, () => 'Key accepted by OpenRouter.');
      case 'gemini': return await http(started, `${base.url}/v1beta/models?pageSize=5`, { 'x-goog-api-key': apiKey.trim() }, countModels);
      case 'azure': return await http(started, `${base.url}/openai/models?api-version=2024-10-21`, { 'api-key': apiKey.trim() }, countModels);
      case 'ollama': return await http(started, `${base.url}/api/tags`, {}, (j) => `Reachable. Local models: ${Array.isArray((j as { models?: unknown[] })?.models) ? (j as { models: unknown[] }).models.length : 0}`);
    }
  } catch (e) {
    return describeFailure(e, started);
  }
}

async function http(started: number, url: string, headers: Record<string, string>, summarise: (json: unknown) => string): Promise<TestResult> {
  const res = await fetch(url, { headers: { accept: 'application/json', ...headers }, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  const text = await res.text();
  if (!res.ok) return { ok: false, status: res.status, latencyMs: Date.now() - started, detail: httpReason(res.status, text) };
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* non-JSON success */ }
  return ok(res.status, started, summarise(json));
}

function countModels(j: unknown): string {
  const o = j as { data?: unknown[]; models?: unknown[]; value?: unknown[] } | null;
  const n = o?.data?.length ?? o?.models?.length ?? o?.value?.length;
  return n === undefined ? 'Key accepted.' : `Key accepted. ${n} model${n === 1 ? '' : 's'} visible.`;
}

function httpReason(status: number, body: string): string {
  const base = status === 401 ? 'Invalid or revoked API key (401).' : status === 403 ? 'Key lacks permission for this endpoint (403).' : status === 404 ? 'Endpoint not found (404): check the API base URL.' : status === 429 ? 'Rate limited (429): the key works but is throttled.' : `Provider returned HTTP ${status}.`;
  // Provider error messages never contain the key we sent; trim them for display.
  const msg = (() => { try { const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string }; return typeof j.error === 'string' ? j.error : j.error?.message ?? j.message ?? ''; } catch { return ''; } })();
  return msg ? `${base} ${msg.slice(0, 200)}` : base;
}

function describeFailure(e: unknown, started: number): TestResult {
  const latencyMs = Date.now() - started;
  if (e instanceof Anthropic.AuthenticationError) return { ok: false, status: 401, latencyMs, detail: 'Invalid or revoked API key (401).' };
  if (e instanceof Anthropic.PermissionDeniedError) return { ok: false, status: 403, latencyMs, detail: 'Key lacks permission (403).' };
  if (e instanceof Anthropic.RateLimitError) return { ok: false, status: 429, latencyMs, detail: 'Rate limited (429): the key works but is throttled.' };
  if (e instanceof Anthropic.APIConnectionError) return { ok: false, status: null, latencyMs, detail: 'Could not reach the provider (network/DNS/TLS).' };
  if (e instanceof Anthropic.APIError) return { ok: false, status: e.status ?? null, latencyMs, detail: `Provider returned HTTP ${e.status ?? '?'}.` };
  const name = e instanceof Error ? e.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') return { ok: false, status: null, latencyMs, detail: `No answer within ${TIMEOUT_MS / 1000}s.` };
  return { ok: false, status: null, latencyMs, detail: 'Could not reach the provider (network/DNS/TLS or redirect refused).' };
}

const ok = (status: number, started: number, detail: string): TestResult => ({ ok: true, status, latencyMs: Date.now() - started, detail });
const fail = (detail: string): TestResult => ({ ok: false, status: null, latencyMs: 0, detail });
