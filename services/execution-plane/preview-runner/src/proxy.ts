/**
 * Public preview proxy (behind nginx, `*.<domain>`): `<preview id>.<domain>` → the preview container.
 * Access: the platform hands the viewer `https://<id>.<domain>/?__msn_access=<token>`; a valid token for THIS preview
 * becomes a host-only cookie and the URL is cleaned with a redirect. Without a valid cookie: 401, nothing forwarded.
 * Forwarding rewrites Host to `localhost:<port>` (dev servers' host checks), strips the access cookie from the request,
 * allows framing only by the console, and pipes WebSocket upgrades.
 */
import http from 'node:http';
import net from 'node:net';
import type { Preview } from './manager.js';
import { verifyAccess } from './token.js';

export const ACCESS_PARAM = '__msn_access';
export const ACCESS_COOKIE = '__msn_preview';

export interface ProxyDeps {
  domain: string; consoleOrigin: string; secret: string;
  get(id: string): Preview | undefined;
  touch(id: string): void;
  now?(): number;
}

/** `<id>.<domain>` → id (lowercase letters/digits only), else null. */
export function previewIdOf(host: string | undefined, domain: string): string | null {
  const h = (host ?? '').toLowerCase().replace(/:\d+$/, '');
  const suffix = `.${domain.toLowerCase()}`;
  if (!h.endsWith(suffix)) return null;
  const id = h.slice(0, -suffix.length);
  return /^[a-z0-9]{8,40}$/.test(id) ? id : null;
}

export function cookieValue(header: string | undefined, name: string): string | null {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
const stripCookie = (header: string | undefined, name: string) => (header ?? '').split(';').filter((p) => p.split('=')[0]?.trim() !== name).join(';').trim();

const page = (title: string, body: string, refresh = false) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh ? '<meta http-equiv="refresh" content="3">' : ''}<title>${title}</title>
<style>body{font:14px system-ui,sans-serif;color:#3d3929;background:#faf9f5;display:grid;place-items:center;min-height:90vh;margin:0}main{max-width:28rem;text-align:center;padding:1rem}h1{font:500 20px Georgia,serif}</style></head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;

function send(res: http.ServerResponse, status: number, html: string, frameAncestors: string) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': `frame-ancestors ${frameAncestors}` });
  res.end(html);
}

type Gate = { ok: true; id: string; preview: Preview } | { ok: false; status: number; title: string; body: string; refresh?: boolean; redirect?: string; setCookie?: string };

/** Access decision for one request (pure over deps). */
export function gate(d: ProxyDeps, host: string | undefined, url: string, cookieHeader: string | undefined): Gate {
  const id = previewIdOf(host, d.domain);
  if (!id) return { ok: false, status: 404, title: 'Unknown preview', body: 'This address is not a preview.' };
  const nowSec = Math.floor((d.now?.() ?? Date.now()) / 1000);
  const u = new URL(url, 'http://x');
  const offered = u.searchParams.get(ACCESS_PARAM);
  if (offered !== null) {
    const v = verifyAccess(d.secret, offered, nowSec);
    if (!v || v.previewId !== id) return { ok: false, status: 401, title: 'Link expired', body: 'Open the preview again from the console.' };
    u.searchParams.delete(ACCESS_PARAM);
    // a path such as `//evil.com` would be a protocol-relative redirect off the preview host: keep it on this host
    return { ok: false, status: 302, title: '', body: '', redirect: `/${u.pathname.replace(/^[/\\]+/, '')}${u.search}`,
      setCookie: `${ACCESS_COOKIE}=${offered}; Path=/; Max-Age=${Math.max(60, v.expiresAt - nowSec)}; HttpOnly; Secure; SameSite=Lax` };
  }
  const c = cookieValue(cookieHeader, ACCESS_COOKIE);
  const v = c ? verifyAccess(d.secret, c, nowSec) : null;
  if (!v || v.previewId !== id) return { ok: false, status: 401, title: 'Sign-in needed', body: 'Open this preview from Code &amp; Reviews in the console.' };
  const p = d.get(id);
  if (!p || p.status === 'stopped' || p.status === 'failed') return { ok: false, status: 410, title: 'Preview stopped', body: 'Start it again from the console.' };
  if (p.status !== 'ready' || !p.target) return { ok: false, status: 503, title: 'Preview is starting…', body: `Current step: ${p.status}. This page refreshes on its own.`, refresh: true };
  return { ok: true, id, preview: p };
}

/**
 * Upstream cookies stay host-only: a `Domain=` attribute would let preview code set cookies for the parent domain (and
 * so for the console and other previews).
 */
export function hostOnlyCookies(setCookie: string | string[] | undefined): string[] | undefined {
  if (setCookie === undefined) return undefined;
  return [setCookie].flat().map((c) => c.split(';').filter((part, i) => i === 0 || !/^\s*domain\s*=/i.test(part)).join(';'));
}

export function createProxyServer(d: ProxyDeps): http.Server {
  const ancestors = d.consoleOrigin;
  const server = http.createServer((req, res) => {
    const g = gate(d, req.headers.host, req.url ?? '/', req.headers.cookie);
    if (!g.ok) {
      if (g.redirect) { res.writeHead(302, { location: g.redirect, 'set-cookie': g.setCookie ?? '', 'cache-control': 'no-store' }); res.end(); return; }
      send(res, g.status, page(g.title, g.body, g.refresh), ancestors);
      return;
    }
    d.touch(g.id);
    const t = g.preview.target!;
    const headers = { ...req.headers, host: `localhost:${t.port}`, 'x-forwarded-host': req.headers.host ?? '', 'x-forwarded-proto': 'https' };
    const cookie = stripCookie(req.headers.cookie, ACCESS_COOKIE);
    if (cookie) headers.cookie = cookie; else delete headers.cookie;
    const up = http.request({ host: t.host, port: t.port, method: req.method, path: req.url, headers }, (ur) => {
      const h = { ...ur.headers };
      delete h['x-frame-options'];
      const cookies = hostOnlyCookies(h['set-cookie']);
      if (cookies) h['set-cookie'] = cookies;
      h['content-security-policy'] = [...[h['content-security-policy']].flat().filter((x): x is string => !!x), `frame-ancestors ${ancestors}`].join(', ');
      // absolute redirects to the container's own host go back through the preview host
      if (typeof h.location === 'string') h.location = h.location.replace(new RegExp(`^https?://(localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0)(:${t.port})?`), '');
      res.writeHead(ur.statusCode ?? 502, h);
      ur.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) send(res, 502, page('Preview not answering', 'The app did not respond. It may have crashed; check the logs in the console.'), ancestors); else res.destroy(); });
    req.pipe(up);
  });
  server.on('upgrade', (req, socket, head) => {
    const g = gate(d, req.headers.host, req.url ?? '/', req.headers.cookie);
    if (!g.ok) { socket.end('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n'); return; }
    d.touch(g.id);
    const t = g.preview.target!;
    const up = net.connect(t.port, t.host, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [k, v] of Object.entries(req.headers)) {
        if (k === 'host') lines.push(`host: localhost:${t.port}`);
        else if (k === 'cookie') { const c = stripCookie(String(v), ACCESS_COOKIE); if (c) lines.push(`cookie: ${c}`); }
        else for (const x of [v].flat()) if (x !== undefined) lines.push(`${k}: ${x}`);
      }
      up.write(lines.join('\r\n') + '\r\n\r\n');
      if (head.length) up.write(head);
      up.pipe(socket); socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  return server;
}
