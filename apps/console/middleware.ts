/**
 * Edge middleware: per-request CSP nonce + authentication gate.
 *  - MSN_CONSOLE_AUTH_MODE=dev: no login (server uses MSN_DEV_TOKEN); refused (HTTP 500) when MSN_ENV=prod.
 *  - default `oidc`: requires the `msn_session` cookie (set by the SSO / invitation / dev-login flows), otherwise redirect
 *    to /login (API: 401). The cookie is only checked for presence here; the platform verifies it on every call, and
 *    console-local routes (chat, settings) verify it via getVerifiedSession().
 */
import { NextResponse, type NextRequest } from 'next/server';
import { SESSION_COOKIE, authConfigError, buildCsp, isPublicPath, sessionFrom } from './lib/auth';

export function middleware(req: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const dev = process.env.NODE_ENV !== 'production';
  const tls = process.env.MSN_ENV === 'staging' || process.env.MSN_ENV === 'prod' || req.headers.get('x-forwarded-proto') === 'https';
  const csp = buildCsp(nonce, dev, !dev && tls, process.env.MSN_PREVIEW_DOMAIN);
  const path = req.nextUrl.pathname;
  const env = {
    MSN_ENV: process.env.MSN_ENV, MSN_CONSOLE_AUTH_MODE: process.env.MSN_CONSOLE_AUTH_MODE, MSN_DEV_TOKEN: process.env.MSN_DEV_TOKEN,
    MSN_DEV_ROLES: process.env.MSN_DEV_ROLES, MSN_DEV_SUBJECT: process.env.MSN_DEV_SUBJECT,
  };

  const cfgErr = authConfigError(env);
  if (cfgErr && !path.startsWith('/api/healthz')) return new NextResponse(cfgErr, { status: 500, headers: { 'content-type': 'text/plain' } });

  if (!isPublicPath(path) && !sessionFrom(env, req.cookies.get(SESSION_COOKIE)?.value)) {
    if (path.startsWith('/api/')) return NextResponse.json({ type: 'about:blank', title: 'unauthenticated', status: 401 }, { status: 401 });
    const url = req.nextUrl.clone();
    url.pathname = '/login';
    url.search = `?next=${encodeURIComponent(path)}`;
    return NextResponse.redirect(url);
  }

  const headers = new Headers(req.headers);
  headers.set('x-nonce', nonce);
  headers.set('content-security-policy', csp); // Next reads the nonce from this request header
  const res = NextResponse.next({ request: { headers } });
  res.headers.set('Content-Security-Policy', csp);
  return res;
}

export const config = {
  matcher: [{ source: '/((?!_next/static|_next/image|favicon.ico).*)' }],
};
