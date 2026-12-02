/**
 * Password sign-in (form POST from /login): e-mail + password, no organization id needed — the platform finds the
 * organization from the e-mail. `tenant` is only sent back when the user picked one (account in several orgs).
 * The session token becomes the httpOnly cookie.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { safeReturnTo } from '@/lib/admin';
import { cookieBase, passwordLogin, PlatformAuthError, sessionMaxAge, consoleOrigin } from '@/lib/admin-flows';
import { isSameOrigin, SESSION_COOKIE } from '@/lib/auth';
import { clientKey, signInLimiter } from '@/lib/server/rate-limit';

export const dynamic = 'force-dynamic';

const TENANT_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function organizationsOf(errors: unknown): { tenantId: string; name: string }[] {
  const list = (errors as { organizations?: unknown } | null)?.organizations;
  if (!Array.isArray(list)) return [];
  return list.flatMap((o) => {
    const t = (o as { tenantId?: unknown }).tenantId;
    const n = (o as { name?: unknown }).name;
    return typeof t === 'string' && TENANT_RE.test(t) ? [{ tenantId: t, name: typeof n === 'string' ? n.slice(0, 120) : t }] : [];
  }).slice(0, 25);
}

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  const f = await req.formData();
  const rawTenant = String(f.get('tenant') ?? '').trim();
  const tenant = TENANT_RE.test(rawTenant) ? rawTenant : '';
  const email = String(f.get('email') ?? '').trim();
  const password = String(f.get('password') ?? '');
  const next = safeReturnTo(String(f.get('next') ?? '/'));
  // the e-mail is echoed back to the form; the password never is
  const back = (error: string, extra: Record<string, string> = {}) =>
    NextResponse.redirect(new URL(`/login?${new URLSearchParams({ email, next, ...(error ? { error } : {}), ...extra })}`, consoleOrigin(req.url)), 303);
  if (!email || !password) return back('Enter your e-mail and password.');
  if (!signInLimiter.hit(`login:${clientKey(req.headers)}`)) return back('Too many sign-in attempts. Wait a minute and try again.');
  try {
    const s = await passwordLogin({ ...(tenant ? { tenant } : {}), email, password }, req.headers.get('user-agent') ?? undefined);
    const res = NextResponse.redirect(new URL(next, consoleOrigin(req.url)), 303);
    const maxAge = sessionMaxAge(s.expiresAt);
    res.cookies.set(SESSION_COOKIE, s.sessionToken, { ...cookieBase(req.url), ...(maxAge !== undefined ? { maxAge } : {}) });
    return res;
  } catch (e) {
    if (e instanceof PlatformAuthError) {
      if (e.problem.reason === 'ORG_CHOICE_REQUIRED') {
        const orgs = organizationsOf(e.problem.errors);
        // the org list is only returned after the password matched; carry it (ids + names) to the picker, never the password
        if (orgs.length) return back('', { orgs: JSON.stringify(orgs) });
      }
      if (e.problem.status === 401) return back('Incorrect e-mail or password. If your organization uses single sign-on, use “Sign in with SSO”.', tenant ? { tenant } : {});
      if (e.problem.status === 429) return back('Too many sign-in attempts. Wait a minute and try again.');
      if (e.problem.reason === 'SSO_REQUIRED') return back('Your organization requires single sign-on. Use “Sign in with SSO”.', tenant ? { tenant, sso: '1' } : { sso: '1' });
      return back(e.problem.detail);
    }
    return back('Sign-in failed. Try again.');
  }
}
