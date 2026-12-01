import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeResults, plainText, webSearch, WebSearchError } from '../lib/server/web-search';
import { webSearchUnavailable } from '../lib/settings-assistant';
import { consoleSearchConfig, webSearchMode } from '../lib/web-search-config';

describe('web search engine selection', () => {
  it('Claude backend always uses the provider-side search', () => {
    expect(webSearchMode('anthropic', {})).toEqual({ kind: 'native' });
    expect(webSearchUnavailable('anthropic')).toBeUndefined();
  });
  it('DeepSeek without an engine is unavailable, with a reason that says how to fix it', () => {
    const m = webSearchMode('deepseek', {});
    expect(m.kind).toBe('unavailable');
    expect(webSearchUnavailable('deepseek', {})).toMatch(/MSN_SEARXNG_URL/);
  });
  it('DeepSeek with SearXNG / Brave / Tavily uses the console engine (SearXNG first)', () => {
    expect(webSearchMode('deepseek', { MSN_SEARXNG_URL: 'http://localhost:8888/' })).toEqual({ kind: 'console', config: { engine: 'searxng', url: 'http://localhost:8888' } });
    expect(consoleSearchConfig({ BRAVE_SEARCH_API_KEY: 'k', TAVILY_API_KEY: 't' })).toEqual({ engine: 'brave', apiKey: 'k' });
    expect(consoleSearchConfig({ TAVILY_API_KEY: ' t ' })).toEqual({ engine: 'tavily', apiKey: 't' });
    expect(webSearchUnavailable('deepseek', { TAVILY_API_KEY: 't' })).toBeUndefined();
  });
  it('MSN_WEB_SEARCH_PROVIDER forces an engine or switches the console engine off', () => {
    const env = { MSN_SEARXNG_URL: 'http://s:8080', TAVILY_API_KEY: 't' };
    expect(consoleSearchConfig({ ...env, MSN_WEB_SEARCH_PROVIDER: 'tavily' })).toEqual({ engine: 'tavily', apiKey: 't' });
    expect(consoleSearchConfig({ ...env, MSN_WEB_SEARCH_PROVIDER: 'brave' })).toBeNull(); // forced but not configured
    expect(consoleSearchConfig({ ...env, MSN_WEB_SEARCH_PROVIDER: 'off' })).toBeNull();
  });
  it('rejects a non-http SearXNG URL', () => {
    expect(consoleSearchConfig({ MSN_SEARXNG_URL: 'file:///etc/passwd' })).toBeNull();
    expect(consoleSearchConfig({ MSN_SEARXNG_URL: 'not a url' })).toBeNull();
  });
});

describe('result sanitising', () => {
  it('strips tags, decodes entities, caps length', () => {
    expect(plainText('<b>Next.js</b> 15 &amp; React&nbsp;19')).toBe('Next.js 15 & React 19');
    expect(plainText('x'.repeat(600)).length).toBe(500);
    expect(plainText(undefined)).toBe('');
  });
  it('keeps only http(s) URLs, de-duplicates, caps the count', () => {
    const rows = [
      { title: 'A', url: 'https://a.example/x', snippet: 's' },
      { title: 'dup', url: 'https://a.example/x' },
      { title: 'js', url: 'javascript:alert(1)' },
      { title: 'B', url: 'http://b.example', published: '2026-11-30' },
      { title: 'C', url: 'https://c.example' },
    ];
    const out = normalizeResults(rows, 2);
    expect(out.map((r) => r.url)).toEqual(['https://a.example/x', 'http://b.example/']);
    expect(out[1]!.published).toBe('2026-11-30');
  });
});

describe('webSearch()', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it('queries SearXNG as JSON and normalises the answer', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ results: [{ title: 'Node 24 release', url: 'https://nodejs.org/en/blog', content: 'LTS <em>notes</em>' }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const r = await webSearch({ engine: 'searxng', url: 'http://localhost:8888' }, '  node   lts ', 3);
    expect(r).toEqual({ engine: 'SearXNG', query: 'node lts', results: [{ title: 'Node 24 release', url: 'https://nodejs.org/en/blog', snippet: 'LTS notes' }] });
    const called = new URL(String((fetchMock.mock.calls[0] as unknown[])[0]));
    expect(called.pathname).toBe('/search');
    expect(called.searchParams.get('format')).toBe('json');
    expect(called.searchParams.get('q')).toBe('node lts');
  });
  it('sends the Brave key as a header, never in the URL', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ web: { results: [] } }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await webSearch({ engine: 'brave', apiKey: 'secret-key' }, 'q');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).not.toContain('secret-key');
    expect((init.headers as Record<string, string>)['x-subscription-token']).toBe('secret-key');
  });
  it('readable errors: HTTP failure, unreachable, bad query', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('forbidden', { status: 403 })));
    await expect(webSearch({ engine: 'searxng', url: 'http://s' }, 'q')).rejects.toThrow(/json format/);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    await expect(webSearch({ engine: 'searxng', url: 'http://s' }, 'q')).rejects.toBeInstanceOf(WebSearchError);
    await expect(webSearch({ engine: 'searxng', url: 'http://s' }, '   ')).rejects.toThrow(/empty/);
    await expect(webSearch({ engine: 'searxng', url: 'http://s' }, 'x'.repeat(401))).rejects.toThrow(/longer/);
  });
});
