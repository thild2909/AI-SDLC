/** Admin "Test login": start an SSO round trip flagged as a test (no session is created; the outcome is stored). */
import { NextResponse, type NextRequest } from 'next/server';
import { callbackUri, cookieBase } from '@/lib/admin-flows';
import { isSameOrigin, OIDC_STATE_COOKIE } from '@/lib/auth';
import { describeError } from '@/lib/errors';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  try {
    const s = await (await api()).admin.sso.startTest.mutate({ redirectUri: callbackUri(req.url) });
    const res = NextResponse.redirect(s.authorizationUrl, 303);
    res.cookies.set(OIDC_STATE_COOKIE, s.state, { ...cookieBase(req.url), path: '/api/auth', maxAge: 600 });
    return res;
  } catch (e) {
    return NextResponse.redirect(new URL(`/admin?${new URLSearchParams({ tab: 'sso', test: 'failed', error: describeError(e).message })}`, req.url), 303);
  }
}
