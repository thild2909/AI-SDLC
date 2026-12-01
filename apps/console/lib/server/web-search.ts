/**
 * Console-side web search for the Workspace assistant when the model provider has no server-side search tool
 * (DeepSeek, …). Engines and their configuration: lib/web-search-config.ts.
 *
 * Safety: only the model's query string leaves the console server (no page fetching: WebFetch stays off); queries are
 * length-capped; results are reduced to title / http(s) URL / plain-text snippet, and the caller screens them for prompt
 * injection like every other tool result.
 */
import { SEARCH_ENGINE_LABEL, type SearchConfig } from '../web-search-config';

export interface WebResult { title: string; url: string; snippet: string; published?: string }
export interface WebSearchResponse { engine: string; query: string; results: WebResult[] }

export const MAX_QUERY_CHARS = 400;
const MAX_RESULTS = 10;
const SNIPPET_CHARS = 500;
const TIMEOUT_MS = 8_000;

export class WebSearchError extends Error {}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
/** Plain text from an HTML-ish snippet (tags dropped, common entities decoded, whitespace collapsed). */
export function plainText(s: unknown, max = SNIPPET_CHARS): string {
  if (typeof s !== 'string') return '';
  const t = s.replace(/<[^>]*>/g, ' ').replace(/&(#?\w+);/g, (m, e: string) => ENTITIES[e] ?? m).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

const httpUrl = (u: unknown): string | null => {
  if (typeof u !== 'string') return null;
  try { const p = new URL(u); return p.protocol === 'http:' || p.protocol === 'https:' ? p.toString() : null; } catch { return null; }
};

/** Normalise raw engine rows: valid http(s) URL, de-duplicated, capped. */
export function normalizeResults(rows: ReadonlyArray<{ title?: unknown; url?: unknown; snippet?: unknown; published?: unknown }>, limit: number): WebResult[] {
  const seen = new Set<string>();
  const out: WebResult[] = [];
  for (const r of rows) {
    const url = httpUrl(r.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const item: WebResult = { title: plainText(r.title, 200) || url, url, snippet: plainText(r.snippet) };
    if (typeof r.published === 'string' && r.published) item.published = r.published.slice(0, 40);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

async function getJson(url: string, init: RequestInit): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new WebSearchError(`search engine unreachable (${e instanceof Error ? e.name : 'network error'})`);
  }
  if (!res.ok) throw new WebSearchError(`search engine answered HTTP ${res.status}${res.status === 403 ? ' (for SearXNG: enable the json format in settings.yml)' : ''}`);
  return res.json().catch(() => { throw new WebSearchError('search engine returned invalid JSON'); });
}

type Row = { title?: unknown; url?: unknown; snippet?: unknown; published?: unknown };

async function rawSearch(cfg: SearchConfig, q: string, n: number): Promise<Row[]> {
  switch (cfg.engine) {
    case 'searxng': {
      const u = new URL(`${cfg.url}/search`);
      u.searchParams.set('q', q); u.searchParams.set('format', 'json'); u.searchParams.set('safesearch', '1');
      const j = await getJson(u.toString(), { headers: { accept: 'application/json' } }) as { results?: Array<{ title?: string; url?: string; content?: string; publishedDate?: string }> };
      return (j.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.content, published: r.publishedDate }));
    }
    case 'brave': {
      const u = new URL('https://api.search.brave.com/res/v1/web/search');
      u.searchParams.set('q', q); u.searchParams.set('count', String(n)); u.searchParams.set('safesearch', 'moderate');
      const j = await getJson(u.toString(), { headers: { accept: 'application/json', 'x-subscription-token': cfg.apiKey } }) as { web?: { results?: Array<{ title?: string; url?: string; description?: string; age?: string }> } };
      return (j.web?.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.description, published: r.age }));
    }
    case 'tavily': {
      const j = await getJson('https://api.tavily.com/search', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({ query: q, max_results: n, search_depth: 'basic', include_answer: false }),
      }) as { results?: Array<{ title?: string; url?: string; content?: string; published_date?: string }> };
      return (j.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.content, published: r.published_date }));
    }
  }
}

/** Run one web search on the configured engine. Throws WebSearchError with a readable message. */
export async function webSearch(cfg: SearchConfig, query: string, limit = 5): Promise<WebSearchResponse> {
  const q = query.replace(/\s+/g, ' ').trim();
  if (!q) throw new WebSearchError('empty query');
  if (q.length > MAX_QUERY_CHARS) throw new WebSearchError(`query longer than ${MAX_QUERY_CHARS} characters`);
  const n = Math.min(Math.max(1, Math.trunc(limit)), MAX_RESULTS);
  const results = normalizeResults(await rawSearch(cfg, q, n), n);
  return { engine: SEARCH_ENGINE_LABEL[cfg.engine], query: q, results };
}
