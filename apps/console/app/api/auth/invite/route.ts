/**
 * Accept an invitation. Tenants with SSO: the invitation rides along the SSO flow (the IdP identity is linked to the
 * invited user; e-mails must match). Tenants without SSO: the single-use token activates the account and opens a session.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { acceptInvitation, callbackUri, cookieBase, invitationInfo, PlatformAuthError, sessionMaxAge, ssoStart } from '@/lib/admin-flows';
import { isSameOrigin, OIDC_STATE_COOKIE, SESSION_COOKIE } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  const token = String((await req.formData()).get('token') ?? '');
  const back = (error: string) => NextResponse.redirect(new URL(`/login/invite?${new URLSearchParams({ error, token })}`, req.url), 303);
  try {
    const info = await invitationInfo(token);
    if (info.ssoEnabled) {
      const s = await ssoStart({ tenant: info.tenantId, redirectUri: callbackUri(req.url), returnTo: '/', invitationToken: token });
      const res = NextResponse.redirect(s.authorizationUrl, 303);
      res.cookies.set(OIDC_STATE_COOKIE, s.state, { ...cookieBase(req.url), path: '/api/auth', maxAge: 600 });
      return res;
    }
    const a = await acceptInvitation(token, req.headers.get('user-agent') ?? undefined);
    const res = NextResponse.redirect(new URL('/', req.url), 303);
    const maxAge = sessionMaxAge(a.expiresAt);
    res.cookies.set(SESSION_COOKIE, a.sessionToken, { ...cookieBase(req.url), ...(maxAge !== undefined ? { maxAge } : {}) });
    return res;
  } catch (e) {
    return back(e instanceof PlatformAuthError ? e.problem.detail : 'The invitation could not be accepted.');
  }
}
