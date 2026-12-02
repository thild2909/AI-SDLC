/**
 * OIDC redirect URI. The `state` must equal the httpOnly state cookie set by /api/auth/sso/start (CSRF / login
 * injection), then the platform consumes it (single use), exchanges the code with the PKCE verifier, validates the
 * ID token and returns an opaque server-side session token, stored in the httpOnly `msn_session` cookie.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { safeReturnTo } from '@/lib/admin';
import { cookieBase, PlatformAuthError, sessionMaxAge, ssoCallback, consoleOrigin } from '@/lib/admin-flows';
import { OIDC_STATE_COOKIE, SESSION_COOKIE } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const state = q.get('state') ?? '';
  const expected = req.cookies.get(OIDC_STATE_COOKIE)?.value;
  const fail = (msg: string) => {
    const r = NextResponse.redirect(new URL(`/login?${new URLSearchParams({ error: msg })}`, consoleOrigin(req.url)), 303);
    r.cookies.delete({ name: OIDC_STATE_COOKIE, path: '/api/auth' });
    return r;
  };
  if (!state || !expected || state !== expected) return fail('Sign-in could not be verified (state mismatch). Please try again.');
  try {
    const r = await ssoCallback({ state, ...(q.get('code') ? { code: q.get('code')! } : {}), ...(q.get('error') ? { error: q.get('error')! } : {}), ...(q.get('error_description') ? { errorDescription: q.get('error_description')! } : {}) }, req.headers.get('user-agent') ?? undefined);
    if (r.purpose === 'test') {
      const res = NextResponse.redirect(new URL(`/admin?tab=sso&test=${r.ok ? 'ok' : 'failed'}`, consoleOrigin(req.url)), 303);
      res.cookies.delete({ name: OIDC_STATE_COOKIE, path: '/api/auth' });
      return res;
    }
    const res = NextResponse.redirect(new URL(safeReturnTo(r.returnTo), consoleOrigin(req.url)), 303);
    const maxAge = sessionMaxAge(r.expiresAt);
    res.cookies.set(SESSION_COOKIE, r.sessionToken, { ...cookieBase(req.url), ...(maxAge !== undefined ? { maxAge } : {}) });
    res.cookies.delete({ name: OIDC_STATE_COOKIE, path: '/api/auth' });
    return res;
  } catch (e) {
    return fail(e instanceof PlatformAuthError ? e.problem.detail : 'Sign-in failed.');
  }
}
