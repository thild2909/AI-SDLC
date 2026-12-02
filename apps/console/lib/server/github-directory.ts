/**
 * Live GitHub data for the plugin directory (server only):
 *   - stats of each curated repository (stars, last push, license, archived) — GET /repos/{owner}/{repo};
 *   - trending skill / plugin repositories, overall or per category — GET /search/repositories, most-starred
 *     repositories pushed in the last 90 days, not archived, not forks, with a minimum star count (quality floor).
 * Cached in memory (stats 6 h, searches 1 h) so an unauthenticated server stays far inside GitHub's rate limits;
 * `GITHUB_TOKEN` (optional, read-only public scope) raises them. Every failure degrades to "no live data".
 */
import { DIRECTORY, type CategoryId, CATEGORY_BY_ID, type RepoStats, type TrendingRepo } from '@/lib/plugin-directory';

const API = 'https://api.github.com';
const STATS_TTL = 6 * 3600_000;
const SEARCH_TTL = 3600_000;
const TIMEOUT = 8000;

interface GhRepo {
  full_name: string; name: string; owner: { login: string }; stargazers_count: number; pushed_at: string | null; created_at: string | null;
  license: { spdx_id: string | null; name: string } | null; archived: boolean; description: string | null; topics?: string[]; fork: boolean;
}

const stats = new Map<string, { at: number; value: RepoStats | null }>();
const searches = new Map<string, { at: number; value: TrendingRepo[] }>();
let blockedUntil = 0;

function headers(): HeadersInit {
  const token = process.env.GITHUB_TOKEN?.trim();
  return { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'msn-console-plugin-directory', ...(token ? { authorization: `Bearer ${token}` } : {}) };
}

let unreachableUntil = 0;

async function gh<T>(path: string): Promise<T | null> {
  if (Date.now() < blockedUntil) throw new Error('GitHub rate limit reached; live data resumes shortly');
  // GitHub unreachable (egress blocked, DNS, timeout): fail fast for a while instead of waiting TIMEOUT per call per visit
  if (Date.now() < unreachableUntil) throw new Error('GitHub is not reachable from the console; showing the curated list');
  let r: Response;
  try {
    r = await fetch(`${API}${path}`, { headers: headers(), signal: AbortSignal.timeout(TIMEOUT), cache: 'no-store' });
  } catch {
    unreachableUntil = Date.now() + 5 * 60_000;
    throw new Error('GitHub is not reachable from the console; showing the curated list');
  }
  if (r.status === 404) return null;
  if (r.status === 403 || r.status === 429) {
    const reset = Number(r.headers.get('x-ratelimit-reset'));
    blockedUntil = Number.isFinite(reset) && reset > 0 ? reset * 1000 : Date.now() + 10 * 60_000;
    throw new Error('GitHub rate limit reached; live data resumes shortly');
  }
  if (!r.ok) throw new Error(`GitHub answered HTTP ${r.status}`);
  return (await r.json()) as T;
}

const toStats = (g: GhRepo): RepoStats => ({
  repo: g.full_name.toLowerCase(), stars: g.stargazers_count, pushedAt: g.pushed_at, license: g.license?.spdx_id && g.license.spdx_id !== 'NOASSERTION' ? g.license.spdx_id : g.license?.name ?? null,
  archived: g.archived, description: g.description, topics: g.topics ?? [],
});

/** Stats of the curated repositories (`null` for a repository that could not be read; missing repos are `null` too). */
export async function directoryStats(): Promise<{ stats: Map<string, RepoStats | null>; error: string | null }> {
  const repos = [...new Set(DIRECTORY.map((e) => e.repo.toLowerCase()))];
  const out = new Map<string, RepoStats | null>();
  let error: string | null = null;
  const stale = repos.filter((r) => { const c = stats.get(r); if (c && Date.now() - c.at < STATS_TTL) { out.set(r, c.value); return false; } return true; });
  // small batches: polite to the API, and one slow repository does not hold the rest
  for (let i = 0; i < stale.length; i += 6) {
    await Promise.all(stale.slice(i, i + 6).map(async (repo) => {
      try {
        const g = await gh<GhRepo>(`/repos/${repo}`);
        const value = g ? toStats(g) : null;
        stats.set(repo, { at: Date.now(), value });
        out.set(repo, value);
      } catch (e) {
        error = (e as Error).message;
        out.set(repo, stats.get(repo)?.value ?? null); // last known value if any
      }
    }));
  }
  return { stats: out, error };
}

const SKILLISH = /skill|plugin|mcp|claude/i;

/**
 * Trending repositories: most stars among repositories about Claude skills / plugins (plus the category's words),
 * pushed in the last 90 days, at least `minStars` stars, not archived, not forks.
 */
export async function trendingRepos(category: CategoryId | null, exclude: Set<string>, limit = 12): Promise<{ items: TrendingRepo[]; error: string | null }> {
  const cat = category ? CATEGORY_BY_ID.get(category) : null;
  const since = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
  const minStars = cat ? 20 : 100;
  const queries = cat
    ? [`${cat.search} claude skills in:name,description,topics`, `${cat.search} claude plugin in:name,description,topics`]
    : ['claude skills in:name,description,topics', 'claude code plugin in:name,description,topics', 'topic:agent-skills'];
  const seen = new Map<string, TrendingRepo>();
  let error: string | null = null;
  // the searches run in parallel (one slow search must not add its timeout to the others)
  const lists = await Promise.all(queries.map(async (base) => {
    const q = `${base} fork:false archived:false stars:>=${minStars} pushed:>=${since}`;
    const key = q;
    let list = searches.get(key);
    if (!list || Date.now() - list.at >= SEARCH_TTL) {
      try {
        const r = await gh<{ items: GhRepo[] }>(`/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=30`);
        list = {
          at: Date.now(),
          value: (r?.items ?? []).filter((g) => !g.fork && !g.archived && SKILLISH.test(`${g.name} ${g.description ?? ''} ${(g.topics ?? []).join(' ')}`))
            .map((g) => ({ ...toStats(g), name: g.name, owner: g.owner.login, createdAt: g.created_at })),
        };
        searches.set(key, list);
      } catch (e) {
        error = (e as Error).message;
        if (!list) return null; // keep a stale answer when there is one
      }
    }
    return list;
  }));
  for (const list of lists) if (list) for (const t of list.value) if (!exclude.has(t.repo) && !seen.has(t.repo)) seen.set(t.repo, t);
  return { items: [...seen.values()].sort((a, b) => b.stars - a.stars).slice(0, limit), error };
}
