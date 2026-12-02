/** Local/dev only: sign in with a platform dev token (MSN_AUTH_DEV_TOKENS). Refused in staging/prod. */
import { NextResponse, type NextRequest } from 'next/server';
import { safeReturnTo } from '@/lib/admin';
import { cookieBase, platformWhoAmI, consoleOrigin } from '@/lib/admin-flows';
import { devLoginAllowed, isSameOrigin, SESSION_COOKIE } from '@/lib/auth';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  if (!devLoginAllowed(process.env)) return NextResponse.json({ error: 'dev-token sign-in is disabled in this environment' }, { status: 403 });
  if (!isSameOrigin(req.method, req.headers.get('origin'), req.headers.get('sec-fetch-site'), req.headers.get('host'))) return NextResponse.json({ error: 'cross-origin request refused' }, { status: 403 });
  const f = await req.formData();
  const token = String(f.get('token') ?? '').trim();
  const next = safeReturnTo(String(f.get('next') ?? '/'));
  const me = token ? await platformWhoAmI(token).catch(() => null) : null;
  if (!me) return NextResponse.redirect(new URL(`/login?${new URLSearchParams({ error: 'The platform rejected this dev token.', next })}`, consoleOrigin(req.url)), 303);
  const res = NextResponse.redirect(new URL(next, consoleOrigin(req.url)), 303);
  res.cookies.set(SESSION_COOKIE, token, { ...cookieBase(req.url), maxAge: 12 * 3600 });
  return res;
}
