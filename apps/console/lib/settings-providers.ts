/**
 * AI model provider catalog for Settings → AI providers (pure; server- and client-safe).
 *
 * Storage contract (owned by the platform Context & Models module, agreed 2026-12-01):
 *   tRPC contextModels.providers.{list, setCredential, clearCredential, test}; REST mirror /v1/context-models/providers.
 *   The secret is WRITE-ONLY (envelope-encrypted at rest); views carry `hasCredential` only. list: member+;
 *   set/clear/test: admin. In prod, set/clear wait for an Inbox approval (`pendingApproval`).
 * The console never stores provider keys itself. "Test connection" with a typed key runs once, server-side, and the
 * key is discarded.
 */
import { z } from 'zod';

export const PROVIDER_KINDS = ['anthropic', 'openai', 'deepseek', 'gemini', 'mistral', 'azure', 'bedrock', 'ollama', 'openrouter', 'groq', 'xai'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export type SecretShape = 'apiKey' | 'aws' | 'none';
export type TestMethod = 'anthropic' | 'openai-compatible' | 'gemini' | 'azure' | 'ollama' | 'openrouter' | 'none';

export interface ProviderSpec {
  kind: ProviderKind;
  label: string;
  vendor: string;
  /** Default API base; `null` = must be provided (Azure) or not applicable (Bedrock). */
  defaultBase: string | null;
  baseRequired: boolean;
  regionRequired: boolean;
  secret: SecretShape;
  /** Placeholder / expected prefix shown in the key field (never validated strictly: vendors change formats). */
  keyHint: string;
  test: TestMethod;
  /** Model families typically served (for orientation in the UI only). */
  models: string;
  docs: string;
}

export const PROVIDERS: readonly ProviderSpec[] = [
  { kind: 'anthropic', label: 'Claude', vendor: 'Anthropic', defaultBase: 'https://api.anthropic.com', baseRequired: false, regionRequired: false, secret: 'apiKey', keyHint: 'sk-ant-…', test: 'anthropic', models: 'Claude Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.2', docs: 'https://platform.claude.com/docs' },
  { kind: 'openai', label: 'OpenAI', vendor: 'OpenAI', defaultBase: 'https://api.openai.com/v1', baseRequired: false, regionRequired: false, secret: 'apiKey', keyHint: 'sk-…', test: 'openai-compatible', models: 'GPT family, o-series, embeddings', docs: 'https://platform.openai.com/docs' },
  { kind: 'deepseek', label: 'DeepSeek', vendor: 'DeepSeek', defaultBase: 'https://api.deepseek.com', baseRequired: false, regionRequired: false, secret: 'apiKey', keyHint: 'sk-…', test: 'openai-compatible', models: 'deepseek-flash, deepseek-v4-pro (also usable by the Workspace assistant via the Anthropic-compatible API)', docs: 'https://api-docs.deepseek.com' },
  { kind: 'gemini', label: 'Gemini', vendor: 'Google', defaultBase: 'https://generativelanguage.googleapis.com', baseRequired: false, regionRequired: false, secret: 'apiKey', keyHint: 'AIza…', test: 'gemini', models: 'Gemini Pro / Flash', docs: 'https://ai.google.dev/gemini-api/docs' },
  { kind: 'mistral', label: 'Mistral', vendor: 'Mistral AI', defaultBase: 'https://api.mistral.ai/v1', baseRequired: false, regionRequired: false, secret: 'apiKey', keyHint: 'API key', test: 'openai-compatible', models: 'Mistral Large, Codestral', docs: 'https://docs.mistral.ai' },
  { kind: 'azure', label: 'Azure OpenAI', vendor: 'Microsoft', defaultBase: null, baseRequired: true, regionRequired: false, secret: 'apiKey', keyHint: 'Azure resource key', test: 'azure', models: 'Your Azure OpenAI deployments', docs: 'https://learn.microsoft.com/azure/ai-services/openai/' },
  { kind: 'bedrock', label: 'Amazon Bedrock', vendor: 'AWS', defaultBase: null, baseRequired: false, regionRequired: true, secret: 'aws', keyHint: 'AKIA…', test: 'none', models: 'Claude and other models on Bedrock', docs: 'https://docs.aws.amazon.com/bedrock/' },
  { kind: 'ollama', label: 'Ollama (local)', vendor: 'Self-hosted', defaultBase: 'http://localhost:11434', baseRequired: true, regionRequired: false, secret: 'none', keyHint: '', test: 'ollama', models: 'Local open-weight models', docs: 'https://ollama.com' },
  { kind: 'openrouter', label: 'OpenRouter', vendor: 'OpenRouter', defaultBase: 'https://openrouter.ai/api/v1', baseRequired: false, regionRequired: false, secret: 'apiKey', keyHint: 'sk-or-…', test: 'openrouter', models: 'Many vendors behind one key', docs: 'https://openrouter.ai/docs' },
  { kind: 'groq', label: 'Groq', vendor: 'Groq', defaultBase: 'https://api.groq.com/openai/v1', baseRequired: false, regionRequired: false, secret: 'apiKey', keyHint: 'gsk_…', test: 'openai-compatible', models: 'Low-latency open models', docs: 'https://console.groq.com/docs' },
  { kind: 'xai', label: 'Grok', vendor: 'xAI', defaultBase: 'https://api.x.ai/v1', baseRequired: false, regionRequired: false, secret: 'apiKey', keyHint: 'xai-…', test: 'openai-compatible', models: 'Grok models', docs: 'https://docs.x.ai' },
];

export const providerSpec = (kind: string): ProviderSpec | undefined => PROVIDERS.find((p) => p.kind === kind);

/** Provider as returned by contextModels.providers.list (contract above). Parsed defensively: the API is external. */
export const ProviderViewSchema = z.object({
  providerId: z.string(),
  kind: z.string(),
  apiBase: z.string().nullable().optional(),
  region: z.string().nullable().optional(),
  enabled: z.boolean(),
  hasCredential: z.boolean(),
  credentialUpdatedAt: z.string().nullable().optional(),
  lastTest: z.object({ ok: z.boolean(), detail: z.string().nullable().optional(), latencyMs: z.number().nullable().optional(), at: z.string().nullable().optional() }).nullable().optional(),
  pendingApproval: z.object({ inboxItemId: z.string() }).nullable().optional(),
}).passthrough();
export type ProviderView = z.infer<typeof ProviderViewSchema>;

export const ProviderListSchema = z.union([z.array(ProviderViewSchema), z.object({ items: z.array(ProviderViewSchema) }).passthrough()])
  .transform((v) => (Array.isArray(v) ? v : v.items));

export type ProviderSecret = string | { accessKeyId: string; secretAccessKey: string };

/** Base URL rules for outbound calls from the console server (SSRF guard for "Test connection"). */
export function checkApiBase(kind: ProviderKind, raw: string | null | undefined): { ok: true; url: string } | { ok: false; error: string } {
  const spec = providerSpec(kind)!;
  const value = (raw ?? '').trim() || spec.defaultBase || '';
  if (!value) return { ok: false, error: spec.baseRequired ? 'API base URL is required for this provider' : 'no API base URL' };
  let u: URL;
  try { u = new URL(value); } catch { return { ok: false, error: 'not a valid URL' }; }
  if (u.username || u.password) return { ok: false, error: 'credentials in the URL are not allowed' };
  if (u.search || u.hash) return { ok: false, error: 'query strings and fragments are not allowed' };
  const local = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(u.hostname) || u.hostname.endsWith('.localhost');
  if (kind === 'ollama') {
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'use http(s)' };
  } else {
    if (u.protocol !== 'https:') return { ok: false, error: 'cloud providers must use https' };
    if (local || isPrivateHost(u.hostname)) return { ok: false, error: 'private or local addresses are only allowed for Ollama' };
  }
  return { ok: true, url: u.toString().replace(/\/+$/, '') };
}

function isPrivateHost(h: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return h.endsWith('.internal') || h.endsWith('.local');
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || a >= 224;
}

/** "sk-ant-…3fA9" style hint for a key the user just typed (shown back after a test; never the full key). */
export const maskKey = (k: string) => (k.length <= 8 ? '••••' : `${k.slice(0, Math.min(6, k.length - 4))}…${k.slice(-4)}`);
