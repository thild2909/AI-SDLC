/**
 * Live previews on the console host: `/project/<slug>/…` is forwarded to the preview runner's proxy
 * (MSN_PREVIEW_PROXY_URL), which checks the access cookie, strips the prefix and runs the request against the app.
 * Requests the app makes to other absolute paths (`fetch('/api/x')`, lazy chunks) carry the preview page as Referer:
 * those go to the preview too (`/project/<slug>/api/x`) — a navigation is redirected there, anything else rewritten.
 */
export const PREVIEW_PREFIX = '/project/';
export const PREVIEW_PATH_HEADER = 'x-msn-preview-path';
const SLUG = /^\/project\/([a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?)(?:\/|$)/;

export const isPreviewPath = (path: string) => path === '/project' || path.startsWith(PREVIEW_PREFIX);

/** The preview a same-origin Referer belongs to, or null. */
export function previewOfReferer(referer: string | null, host: string | null): string | null {
  if (!referer || !host) return null;
  let r: URL;
  try { r = new URL(referer); } catch { return null; }
  if (r.host !== host) return null;
  return SLUG.exec(r.pathname)?.[1] ?? null;
}

/** Console cookies (session, preferences) never reach preview apps. */
export function stripConsoleCookies(cookie: string | null): string {
  return (cookie ?? '').split(';').map((c) => c.trim()).filter((c) => { const n = c.split('=')[0] ?? ''; return n && !n.startsWith('msn_') && !n.startsWith('__Host-') && !n.startsWith('__Secure-'); }).join('; ');
}

const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer', 'host', 'content-length',
  'accept-encoding', 'cookie', PREVIEW_PATH_HEADER, 'x-nonce', 'content-security-policy']);

/** Forwards one request to the runner proxy; the response (status, headers, every Set-Cookie, streamed body) as is. */
export async function forwardToPreview(req: Request, path: string, base: string | undefined, fetchImpl: typeof fetch = fetch): Promise<Response> {
  if (!base) return new Response('Live previews are not configured on this console.', { status: 404, headers: { 'content-type': 'text/plain' } });
  if (!isPreviewPath(path)) return new Response('not a preview address', { status: 400 });
  const headers = new Headers();
  req.headers.forEach((v, k) => { if (!HOP.has(k)) headers.set(k, v); });
  const cookie = stripConsoleCookies(req.headers.get('cookie'));
  if (cookie) headers.set('cookie', cookie);
  headers.set('x-forwarded-host', req.headers.get('host') ?? '');
  headers.set('x-forwarded-proto', req.headers.get('x-forwarded-proto') ?? 'https');
  const hasBody = !['GET', 'HEAD'].includes(req.method);
  let up: Response;
  try {
    up = await fetchImpl(`${base.replace(/\/+$/, '')}${path}`, {
      method: req.method, headers, redirect: 'manual', cache: 'no-store',
      ...(hasBody ? { body: req.body, duplex: 'half' } : {}),
    } as RequestInit);
  } catch {
    return new Response('The preview runner is not answering. Try again in a moment.', { status: 502, headers: { 'content-type': 'text/plain' } });
  }
  const out = new Headers();
  up.headers.forEach((v, k) => { if (k !== 'set-cookie' && k !== 'content-encoding' && !HOP.has(k)) out.set(k, v); });
  for (const c of up.headers.getSetCookie?.() ?? []) out.append('set-cookie', c);
  return new Response(up.body, { status: up.status, statusText: up.statusText, headers: out });
}
