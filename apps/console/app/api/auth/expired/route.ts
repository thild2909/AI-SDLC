/**
 * GET /api/auth/expired — the session cookie is no longer accepted by the platform (expired, revoked or forged):
 * drop it and send the user to /login. Only clears a cookie the platform actually rejects, so it cannot be used to
 * sign someone out of a valid session.
 */
import { consoleOrigin } from '@/lib/admin-flows';
import { NextResponse, type NextRequest } from 'next/server';
import { SESSION_COOKIE } from '@/lib/auth';
import { hasStaleSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const url = new URL('/login', consoleOrigin(req.url));
  const stale = await hasStaleSession();
  if (stale) url.searchParams.set('expired', '1');
  const next = req.nextUrl.searchParams.get('next');
  if (next && next.startsWith('/') && !next.startsWith('//')) url.searchParams.set('next', next);
  const res = NextResponse.redirect(url, 303);
  if (stale) res.cookies.delete(SESSION_COOKIE);
  return res;
}
