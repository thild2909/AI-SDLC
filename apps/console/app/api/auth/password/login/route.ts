/** Password sign-in (form POST from /login): platform verifies, the session token becomes the httpOnly cookie. */
import { NextResponse, type NextRequest } from 'next/server';
import { safeReturnTo } from '@/lib/admin';
import { cookieBase, passwordLogin, PlatformAuthError, sessionMaxAge } from '@/lib/admin-flows';
import { isSameOrigin, SESSION_COOKIE } from '@/lib/auth';
import { clientKey, signInLimiter } from '@/lib/server/rate-limit';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  const f = await req.formData();
  const tenant = String(f.get('tenant') ?? '').trim();
  const email = String(f.get('email') ?? '').trim();
  const password = String(f.get('password') ?? '');
  const next = safeReturnTo(String(f.get('next') ?? '/'));
  // the e-mail is echoed back to the form; the password never is
  const back = (error: string) => NextResponse.redirect(new URL(`/login?${new URLSearchParams({ tenant, email, next, error })}`, req.url), 303);
  if (!tenant || !email || !password) return back('Enter your organization, e-mail and password.');
  if (!signInLimiter.hit(`login:${clientKey(req.headers)}`)) return back('Too many sign-in attempts. Wait a minute and try again.');
  try {
    const s = await passwordLogin({ tenant, email, password }, req.headers.get('user-agent') ?? undefined);
    const res = NextResponse.redirect(new URL(next, req.url), 303);
    const maxAge = sessionMaxAge(s.expiresAt);
    res.cookies.set(SESSION_COOKIE, s.sessionToken, { ...cookieBase(req.url), ...(maxAge !== undefined ? { maxAge } : {}) });
    return res;
  } catch (e) {
    if (e instanceof PlatformAuthError) {
      if (e.problem.status === 401) return back('Invalid e-mail or password, or the account is temporarily locked.');
      if (e.problem.status === 429) return back('Too many sign-in attempts. Wait a minute and try again.');
      return back(e.problem.detail);
    }
    return back('Sign-in failed. Try again.');
  }
}
