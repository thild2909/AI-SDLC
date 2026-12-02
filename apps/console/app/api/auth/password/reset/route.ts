/** Complete an admin-issued password reset link (form POST from /login/reset): new password → fresh session. */
import { NextResponse, type NextRequest } from 'next/server';
import { completePasswordReset, cookieBase, PlatformAuthError, sessionMaxAge, consoleOrigin } from '@/lib/admin-flows';
import { isSameOrigin, SESSION_COOKIE } from '@/lib/auth';
import { clientKey, signInLimiter } from '@/lib/server/rate-limit';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  const f = await req.formData();
  const token = String(f.get('token') ?? '');
  const password = String(f.get('password') ?? '');
  const back = (error: string) => NextResponse.redirect(new URL(`/login/reset?${new URLSearchParams({ token, error })}`, consoleOrigin(req.url)), 303);
  if (password !== String(f.get('confirm') ?? '')) return back('The two passwords do not match.');
  if (!signInLimiter.hit(`reset:${clientKey(req.headers)}`)) return back('Too many attempts. Wait a minute and try again.');
  try {
    const s = await completePasswordReset(token, password, req.headers.get('user-agent') ?? undefined);
    const res = NextResponse.redirect(new URL('/account?reset=1', consoleOrigin(req.url)), 303);
    const maxAge = sessionMaxAge(s.expiresAt);
    res.cookies.set(SESSION_COOKIE, s.sessionToken, { ...cookieBase(req.url), ...(maxAge !== undefined ? { maxAge } : {}) });
    return res;
  } catch (e) {
    return back(e instanceof PlatformAuthError ? e.problem.detail : 'The password could not be reset.');
  }
}
