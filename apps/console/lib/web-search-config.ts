/**
 * Workspace web search: which engine runs it (pure; server-side use, no network).
 *
 * - Claude backend (provider `anthropic`): Anthropic's server-side WebSearch tool; the search runs at the model provider.
 * - Every other backend (DeepSeek, …): the console's own `web_search` tool, which calls a search engine configured here.
 *   Order (first match wins; MSN_WEB_SEARCH_PROVIDER forces one, `off` disables the console engine):
 *     1. SearXNG   MSN_SEARXNG_URL        free, self-hosted (deploy/local/compose.yaml service `searxng`), no API key
 *     2. Brave     BRAVE_SEARCH_API_KEY   Brave Search API (free tier available)
 *     3. Tavily    TAVILY_API_KEY         Tavily search API (free tier available)
 */
export type Env = Record<string, string | undefined>;
export type SearchEngine = 'searxng' | 'brave' | 'tavily';
export type SearchConfig =
  | { engine: 'searxng'; url: string }
  | { engine: 'brave'; apiKey: string }
  | { engine: 'tavily'; apiKey: string };

export const SEARCH_ENGINE_LABEL: Record<SearchEngine, string> = { searxng: 'SearXNG', brave: 'Brave Search', tavily: 'Tavily' };

const val = (env: Env, k: string) => env[k]?.trim() || undefined;

function searxngUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? raw.replace(/\/+$/, '') : undefined;
  } catch { return undefined; }
}

/** The console-side search engine, or null when none is configured (or MSN_WEB_SEARCH_PROVIDER=off). */
export function consoleSearchConfig(env: Env): SearchConfig | null {
  const forced = val(env, 'MSN_WEB_SEARCH_PROVIDER')?.toLowerCase();
  if (forced === 'off' || forced === 'none') return null;
  const candidates: Array<() => SearchConfig | null> = [
    () => { const url = searxngUrl(val(env, 'MSN_SEARXNG_URL')); return url ? { engine: 'searxng', url } : null; },
    () => { const apiKey = val(env, 'BRAVE_SEARCH_API_KEY'); return apiKey ? { engine: 'brave', apiKey } : null; },
    () => { const apiKey = val(env, 'TAVILY_API_KEY'); return apiKey ? { engine: 'tavily', apiKey } : null; },
  ];
  const order: SearchEngine[] = ['searxng', 'brave', 'tavily'];
  if (forced && (order as string[]).includes(forced)) return candidates[order.indexOf(forced as SearchEngine)]!();
  for (const c of candidates) { const r = c(); if (r) return r; }
  return null;
}

export type WebSearchMode = { kind: 'native' } | { kind: 'console'; config: SearchConfig } | { kind: 'unavailable'; reason: string };

/** How a chat turn searches the web for this assistant provider. */
export function webSearchMode(provider: string, env: Env): WebSearchMode {
  if (provider === 'anthropic') return { kind: 'native' };
  const config = consoleSearchConfig(env);
  if (config) return { kind: 'console', config };
  return {
    kind: 'unavailable',
    reason: 'Web search needs a search engine for this model provider: set MSN_SEARXNG_URL (free, self-hosted: docker compose service "searxng"), BRAVE_SEARCH_API_KEY or TAVILY_API_KEY on the console server — or switch to the Claude backend (Settings → Workspace assistant).',
  };
}
