/**
 * Web search connector (`web.search`): returns search RESULTS (title, url, snippet, published date, rank, provider) for the
 * agent to then `web.fetch` and hand to the AI research assessment (`POST /v1/research:assess`).
 *
 * - Pluggable providers behind one interface: SearXNG JSON API (self-hostable, keyless) and the Brave Search API.
 *   Each provider is its own gateway backend (`web_search_<provider>`), ordered by config, so breaker, health evidence,
 *   attempts and posture-checked fallback work exactly as for every other capability.
 * - The provider host is egress-checked by the guard (same allow-list as web.fetch; empty allow-list ⇒ denied).
 * - Results are target content ⇒ untrusted; the gateway nonce-wraps them.
 * - URLs are normalised (tracking params, fragments, credentials stripped) and deduped; result count and text are capped.
 * - Never scrapes logged-in platforms, never sends cookies or personal credentials (Agent Reach AR10: avoid). The only
 *   credential is the provider API key, sent in a header and never echoed in items or errors.
 */
import { GatewayError } from '../core/errors.js';
import { fingerprintHash } from '../core/health.js';
import type { BackendInvocationContext, ToolBackend } from '../core/types.js';
import { need, type HttpClient } from './http.js';

export const WEB_SEARCH_PROVIDERS = ['searxng', 'brave'] as const;
export type WebSearchProviderName = (typeof WEB_SEARCH_PROVIDERS)[number];
export const webSearchBackendId = (p: WebSearchProviderName | 'unconfigured') => `web_search_${p}`;

export const MAX_SEARCH_RESULTS = 20;
export const MAX_SNIPPET_CHARS = 500;
export const MAX_TITLE_CHARS = 300;

export type Freshness = 'day' | 'week' | 'month' | 'year';
export interface SearchQuery { query: string; limit: number; language?: string; freshness?: Freshness }
/** Provider-native result before normalisation. */
export interface RawSearchResult { title?: unknown; url?: unknown; snippet?: unknown; published?: unknown }
export interface SearchResult { rank: number; title: string; url: string; snippet: string; published_at?: string; provider: WebSearchProviderName }

/** A search provider: one JSON HTTP API. Throw GatewayError for classified failures (http.json already maps statuses). */
export interface SearchProvider {
  readonly name: WebSearchProviderName;
  search(q: SearchQuery, signal?: AbortSignal): Promise<RawSearchResult[]>;
  /** Cheap live probe for health evidence (must return > 0 items when healthy). */
  probe(): Promise<unknown[]>;
  /** Config fingerprint WITHOUT secrets (base URL, key presence only). */
  fingerprint(): string;
}

// ---------------------------------------------------------------- normalisation

const TRACKING = /^(utm_[a-z0-9_]+|gclid|dclid|fbclid|msclkid|yclid|igshid|mc_cid|mc_eid|_ga|_gl|_hsenc|_hsmi|ref_src|spm)$/i;

/** Normalised result URL: http(s) only, no credentials, no fragment, no tracking params, lower-case host, no default port. */
export function normalizeResultUrl(raw: string): string | undefined {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return undefined; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  u.username = ''; u.password = ''; u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
  u.hostname = u.hostname.toLowerCase();
  let s = u.toString();
  if (s.endsWith('?')) s = s.slice(0, -1);
  return s;
}

/** Dedupe key: scheme-, www- and trailing-slash-insensitive, sorted query (aligned with research `canonical_url`). */
export function dedupeKey(normalized: string): string {
  const u = new URL(normalized);
  const q = [...u.searchParams.entries()].sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv)).map(([k, v]) => `${k}=${v}`).join('&');
  const path = u.pathname.replace(/\/+$/, '') || '';
  return `${u.host.replace(/^www\./, '')}${path}${q ? `?${q}` : ''}`;
}

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#x27;': "'", '&nbsp;': ' ' };
/** Provider snippets may carry highlight markup (`<strong>`): strip tags, decode common entities, collapse whitespace, cap. */
export function cleanText(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  const t = v.replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot|#39|#x27|nbsp);/g, (m) => ENTITIES[m] ?? m).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

const toIsoDate = (v: unknown): string | undefined => {
  if (typeof v !== 'string' || !v.trim()) return undefined;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
};

/** Normalise, drop invalid, dedupe (first = best rank wins) and cap; ranks are 1-based after dedupe. */
export function normalizeResults(raw: readonly RawSearchResult[], provider: WebSearchProviderName, limit: number): SearchResult[] {
  const cap = Math.max(1, Math.min(limit, MAX_SEARCH_RESULTS));
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  for (const r of raw) {
    if (out.length >= cap) break;
    const url = typeof r.url === 'string' ? normalizeResultUrl(r.url) : undefined;
    if (!url) continue;
    const key = dedupeKey(url);
    if (seen.has(key)) continue;
    seen.add(key);
    const item: SearchResult = { rank: out.length + 1, title: cleanText(r.title, MAX_TITLE_CHARS) || new URL(url).host, url, snippet: cleanText(r.snippet, MAX_SNIPPET_CHARS), provider };
    const published = toIsoDate(r.published);
    if (published) item.published_at = published;
    out.push(item);
  }
  return out;
}

// ---------------------------------------------------------------- providers

const trimBase = (u: string) => u.replace(/\/+$/, '');

/** SearXNG JSON API (`/search?format=json`); the instance must enable the json format (else HTTP 403). Keyless. */
export class SearxngProvider implements SearchProvider {
  readonly name = 'searxng' as const;
  private readonly base: string;
  constructor(baseUrl: string, private readonly http: HttpClient) { this.base = trimBase(baseUrl); }

  async search(q: SearchQuery, signal?: AbortSignal): Promise<RawSearchResult[]> {
    const p = new URLSearchParams({ q: q.query, format: 'json', safesearch: '1' });
    if (q.language) p.set('language', q.language);
    if (q.freshness) p.set('time_range', q.freshness);
    const r = await this.http.json<{ results?: { url?: string; title?: string; content?: string; publishedDate?: string | null }[] }>(
      `${this.base}/search?${p.toString()}`, { ...(signal ? { signal } : {}) },
      (res) => (res.status === 403 ? new GatewayError('PERMISSION_DENIED', 'SearXNG refused the JSON API (enable `json` in search.formats of the instance settings)') : undefined));
    return (r?.results ?? []).map((x) => ({ title: x.title, url: x.url, snippet: x.content, published: x.publishedDate ?? undefined }));
  }
  async probe(): Promise<unknown[]> {
    const c = await this.http.json<{ engines?: unknown[] }>(`${this.base}/config`);
    return c ? [{ provider: this.name, engines: Array.isArray(c.engines) ? c.engines.length : 0 }] : [];
  }
  fingerprint(): string { return `searxng@${fingerprintHash(this.base, 1)}`; }
}

const BRAVE_FRESHNESS: Record<Freshness, string> = { day: 'pd', week: 'pw', month: 'pm', year: 'py' };

/** Brave Search API (`/res/v1/web/search`, header `X-Subscription-Token`). 401/403 ⇒ PERMISSION_DENIED, 429 ⇒ RATE_LIMITED. */
export class BraveProvider implements SearchProvider {
  readonly name = 'brave' as const;
  private readonly base: string;
  constructor(private readonly apiKey: string, private readonly http: HttpClient, baseUrl = 'https://api.search.brave.com') { this.base = trimBase(baseUrl); }

  private call(q: SearchQuery, signal?: AbortSignal) {
    const p = new URLSearchParams({ q: q.query, count: String(Math.min(q.limit, MAX_SEARCH_RESULTS)), safesearch: 'moderate' });
    if (q.language) p.set('search_lang', q.language.slice(0, 2));
    if (q.freshness) p.set('freshness', BRAVE_FRESHNESS[q.freshness]);
    return this.http.json<{ web?: { results?: { url?: string; title?: string; description?: string; page_age?: string }[] } }>(
      `${this.base}/res/v1/web/search?${p.toString()}`, { headers: { 'x-subscription-token': this.apiKey }, ...(signal ? { signal } : {}) });
  }
  async search(q: SearchQuery, signal?: AbortSignal): Promise<RawSearchResult[]> {
    const r = await this.call(q, signal);
    return (r?.web?.results ?? []).map((x) => ({ title: x.title, url: x.url, snippet: x.description, published: x.page_age }));
  }
  /** Costs one API request (count=1): keep MSN_TOOL_HEALTH_INTERVAL_S in mind for metered plans. */
  async probe(): Promise<unknown[]> {
    const r = await this.call({ query: 'open source software', limit: 1 });
    return (r?.web?.results ?? []).slice(0, 1).map(() => ({ provider: this.name, ok: true }));
  }
  fingerprint(): string { return `brave@${fingerprintHash(this.base, this.apiKey ? 'key' : 'nokey', 1)}`; }
}

// ---------------------------------------------------------------- gateway backends

const FRESHNESS = new Set<Freshness>(['day', 'week', 'month', 'year']);

/** One provider as a gateway backend (`web_search_<provider>`). */
export class WebSearchBackend implements ToolBackend {
  readonly id: string;
  constructor(private readonly provider: SearchProvider, private readonly defaultLimit = 10) { this.id = webSearchBackendId(provider.name); }

  async invoke(args: Record<string, unknown>, ctx: BackendInvocationContext): Promise<unknown[]> {
    const query = need(args, 'query').trim();
    if (!query) throw new GatewayError('BAD_INPUT', 'query is required');
    const limit = Math.max(1, Math.min(Number(args['limit'] ?? this.defaultLimit) || this.defaultLimit, MAX_SEARCH_RESULTS));
    const q: SearchQuery = { query, limit };
    if (typeof args['language'] === 'string' && args['language']) q.language = args['language'];
    if (typeof args['freshness'] === 'string' && FRESHNESS.has(args['freshness'] as Freshness)) q.freshness = args['freshness'] as Freshness;
    const raw = await this.provider.search(q, ctx.signal);
    return normalizeResults(raw, this.provider.name, limit);
  }
  liveTest(): Promise<unknown[]> { return this.provider.probe(); }
  fingerprint(): string { return `web_search@${this.provider.fingerprint()}`; }
}

export const UNCONFIGURED_SEARCH_MESSAGE = 'web.search has no provider configured: set MSN_WEB_SEARCH_SEARXNG_URL (self-hosted, keyless) '
  + 'and/or MSN_WEB_SEARCH_BRAVE_API_KEY, and allow the provider host in MSN_TOOL_EGRESS_RULES. Until then use web.fetch on known URLs.';

/**
 * Placeholder registered when no provider is configured: the capability stays listed, invocations fail with a clear
 * message (UPSTREAM_BROKEN: "use another capability or report the outage") and live health evidence is unhealthy.
 */
export class UnconfiguredWebSearchBackend implements ToolBackend {
  readonly id = webSearchBackendId('unconfigured');
  async invoke(): Promise<unknown[]> { throw new GatewayError('UPSTREAM_BROKEN', UNCONFIGURED_SEARCH_MESSAGE); }
  async liveTest(): Promise<unknown[]> { throw new GatewayError('UPSTREAM_BROKEN', UNCONFIGURED_SEARCH_MESSAGE); }
  fingerprint(): string { return 'web_search@unconfigured'; }
}

export interface WebSearchConfig { order: WebSearchProviderName[]; searxngUrl?: string; braveApiKey?: string; braveUrl?: string; defaultLimit: number }

/** Build the configured provider backends in config order (providers listed in `order` but not configured are skipped). */
export function webSearchBackends(cfg: WebSearchConfig, http: HttpClient): ToolBackend[] {
  const out: ToolBackend[] = [];
  for (const name of cfg.order) {
    if (name === 'searxng' && cfg.searxngUrl) out.push(new WebSearchBackend(new SearxngProvider(cfg.searxngUrl, http), cfg.defaultLimit));
    if (name === 'brave' && cfg.braveApiKey) out.push(new WebSearchBackend(new BraveProvider(cfg.braveApiKey, http, cfg.braveUrl), cfg.defaultLimit));
  }
  return out.length ? out : [new UnconfiguredWebSearchBackend()];
}
