/**
 * Edge middleware: per-request CSP nonce + authentication gate.
 *  - MSN_CONSOLE_AUTH_MODE=dev: no login (server uses MSN_DEV_TOKEN); refused (HTTP 500) when MSN_ENV=prod.
 *  - default `oidc`: requires the `msn_session` cookie (set by the SSO / invitation / dev-login flows), otherwise redirect
 *    to /login (API: 401). The cookie is only checked for presence here; the platform verifies it on every call, and
 *    console-local routes (chat, settings) verify it via getVerifiedSession().
 */
import { NextResponse, type NextRequest } from 'next/server';
import { SESSION_COOKIE, authConfigError, buildCsp, isPublicPath, sessionFrom } from './lib/auth';
import { PREVIEW_PATH_HEADER, isPreviewPath, previewOfReferer } from './lib/preview-route';

/** An absolute URL on the public host (nginx sets Host / X-Forwarded-Proto); NextURL would re-add a trailing slash. */
function publicUrl(req: NextRequest, pathAndSearch: string): URL {
  const host = req.headers.get('host') ?? req.nextUrl.host;
  const proto = req.headers.get('x-forwarded-proto') ?? req.nextUrl.protocol.replace(/:$/, '');
  return new URL(pathAndSearch, `${proto}://${host}`);
}

export function middleware(req: NextRequest) {
  const path0 = req.nextUrl.pathname;
  // live previews (/project/<slug>/…): access is checked by the preview runner (signed link → cookie), not the console session
  if (isPreviewPath(path0)) {
    const headers = new Headers(req.headers);
    headers.set(PREVIEW_PATH_HEADER, `${path0}${req.nextUrl.search}`);
    return NextResponse.next({ request: { headers } });
  }
  // a preview app's own absolute requests (fetch('/api/x'), lazy chunks): back to that preview
  const slug = previewOfReferer(req.headers.get('referer'), req.headers.get('host'));
  if (slug) {
    const target = `/project/${slug}${path0}${req.nextUrl.search}`;
    if (req.headers.get('sec-fetch-mode') === 'navigate') return NextResponse.redirect(publicUrl(req, target), 307);
    const headers = new Headers(req.headers);
    headers.set(PREVIEW_PATH_HEADER, target);
    return NextResponse.rewrite(new URL(`/project/${slug}${path0}`, req.url), { request: { headers } });
  }
  if (path0.startsWith('/_next/') || path0 === '/favicon.ico') return NextResponse.next();
  // trailing slashes are kept for previews (skipTrailingSlashRedirect); console pages drop them as before
  if (path0.length > 1 && path0.endsWith('/')) {
    return NextResponse.redirect(publicUrl(req, `${path0.replace(/\/+$/, '') || '/'}${req.nextUrl.search}`), 308);
  }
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
  // every path: a preview app's own chunks (/_next/static/… of a Next.js app) are routed by their Referer
  matcher: [{ source: '/:path*' }],
};
