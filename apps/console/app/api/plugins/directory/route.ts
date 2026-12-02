/**
 * GET /api/plugins/directory[?category=<id>] — the plugin directory for the Plugins page:
 *   items     curated Claude plugin / skill repositories (lib/plugin-directory), in the category when given, each with
 *             its live GitHub stats; repositories GitHub reports as missing are left out;
 *   trending  most-starred skill / plugin repositories on GitHub pushed in the last 90 days (category words when given).
 * Read-only, signed-in users. GitHub failures degrade to "no live data" with a `note`.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { CATEGORY_BY_ID, entriesIn, type CategoryId, type DirectoryAnswer, type DirectoryItem } from '@/lib/plugin-directory';
import { directoryStats, trendingRepos } from '@/lib/server/github-directory';
import { getVerifiedSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  if (!(await getVerifiedSession())) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  const c = req.nextUrl.searchParams.get('category');
  const category = c && CATEGORY_BY_ID.has(c as CategoryId) ? c as CategoryId : null;
  if (c && !category) return NextResponse.json({ error: `unknown category "${c}"` }, { status: 400 });

  const { stats, error: statsError } = await directoryStats();
  const items: DirectoryItem[] = entriesIn(category)
    .map((e) => ({ ...e, stats: stats.get(e.repo.toLowerCase()) ?? null }))
    // a repository GitHub answered 404 for is cached as null *with* no error: drop it only when GitHub was reachable
    .filter((e) => e.stats !== null || statsError !== null);
  const curated = new Set(items.map((e) => e.repo.toLowerCase()));
  const trending = await trendingRepos(category, curated);
  const body: DirectoryAnswer = { items, trending: trending.items, note: trending.error ?? statsError, fetchedAt: new Date().toISOString() };
  return NextResponse.json(body, { headers: { 'cache-control': 'private, max-age=300' } });
}
