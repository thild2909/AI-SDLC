/** Begin SSO: platform creates state + nonce + PKCE; the state is bound to this browser (httpOnly cookie), then → IdP. */
import { NextResponse, type NextRequest } from 'next/server';
import { safeReturnTo } from '@/lib/admin';
import { callbackUri, cookieBase, PlatformAuthError, ssoStart, consoleOrigin } from '@/lib/admin-flows';
import { isSameOrigin, OIDC_STATE_COOKIE } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  const f = await req.formData();
  const tenant = String(f.get('tenant') ?? '').trim();
  const next = safeReturnTo(String(f.get('next') ?? '/'));
  const invitation = String(f.get('invitation') ?? '') || undefined;
  const back = (error: string) => NextResponse.redirect(new URL(`/login?${new URLSearchParams({ error, tenant, next })}`, consoleOrigin(req.url)), 303);
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(tenant)) return back('Enter your organization (tenant) id.');
  try {
    const s = await ssoStart({ tenant, redirectUri: callbackUri(req.url), returnTo: next, ...(invitation ? { invitationToken: invitation } : {}) });
    const res = NextResponse.redirect(s.authorizationUrl, 303);
    res.cookies.set(OIDC_STATE_COOKIE, s.state, { ...cookieBase(req.url), path: '/api/auth', maxAge: 600 });
    return res;
  } catch (e) {
    return back(e instanceof PlatformAuthError ? e.problem.detail : 'Could not start single sign-on.');
  }
}
