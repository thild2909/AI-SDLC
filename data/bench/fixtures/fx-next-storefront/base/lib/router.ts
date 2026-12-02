/**
 * The tiny "framework": file-system routing in the Next.js app-router layout.
 *   app/<segments>/page.ts   default export (props) => HTML string, wrapped by app/layout.ts
 *   app/<segments>/route.ts  named exports GET / POST / PUT / PATCH / DELETE (request, { params }) => Response
 *   [name] directories are dynamic segments. app/globals.css is served at /globals.css.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NotFoundError } from './navigation.ts';
import { esc } from './html.ts';

export const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'app');

export interface PageProps {
  params: Record<string, string>;
  searchParams: URLSearchParams;
  request: Request;
}

export interface RouteContext {
  params: Record<string, string>;
}

export interface RouteEntry {
  kind: 'page' | 'route';
  /** URL pattern like /category/[slug] */
  pattern: string;
  file: string;
  dynamic: boolean;
}

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

export function discoverRoutes(): RouteEntry[] {
  const entries: RouteEntry[] = [];
  for (const file of walk(APP_DIR)) {
    const rel = relative(APP_DIR, file).split(sep);
    const base = rel.pop();
    if (base !== 'page.ts' && base !== 'route.ts') continue;
    const pattern = '/' + rel.join('/');
    entries.push({ kind: base === 'page.ts' ? 'page' : 'route', pattern, file, dynamic: pattern.includes('[') });
  }
  // static routes win over dynamic ones
  return entries.sort((a, b) => Number(a.dynamic) - Number(b.dynamic) || a.pattern.localeCompare(b.pattern));
}

export function matchRoute(pattern: string, pathname: string): Record<string, string> | null {
  const ps = pattern.split('/').filter(Boolean);
  const us = pathname.split('/').filter(Boolean);
  if (ps.length !== us.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < ps.length; i++) {
    const m = ps[i].match(/^\[(\w+)\]$/);
    if (m) params[m[1]] = decodeURIComponent(us[i]);
    else if (ps[i] !== us[i]) return null;
  }
  return params;
}

async function load(file: string): Promise<Record<string, unknown>> {
  return import(pathToFileURL(file).href);
}

/** Wrap page HTML in app/layout.ts and return a complete HTML document. */
export async function renderDocument(request: Request, children: string): Promise<string> {
  const layout = await load(join(APP_DIR, 'layout.ts'));
  const RootLayout = layout.default as (p: { children: string; request: Request }) => string | Promise<string>;
  return RootLayout({ children, request });
}

export function htmlResponse(html: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
}

async function notFoundPage(request: Request): Promise<Response> {
  const html = await renderDocument(request, `<h1>Page not found</h1><p><a href="/">Back to the shop</a></p>`);
  return htmlResponse(html, 404);
}

export async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/globals.css' && request.method === 'GET') {
    return new Response(readFileSync(join(APP_DIR, 'globals.css'), 'utf8'), { headers: { 'content-type': 'text/css' } });
  }
  for (const r of discoverRoutes()) {
    const params = matchRoute(r.pattern, url.pathname);
    if (!params) continue;
    const mod = await load(r.file);
    if (r.kind === 'route') {
      const fn = mod[request.method] as ((req: Request, ctx: RouteContext) => Promise<Response> | Response) | undefined;
      if (!fn) return Response.json({ error: 'method_not_allowed' }, { status: 405, headers: { allow: METHODS.filter((m) => m in mod).join(', ') } });
      return fn(request, { params });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') continue;
    try {
      const Page = mod.default as (p: PageProps) => string | Promise<string>;
      const body = await Page({ params, searchParams: url.searchParams, request });
      return htmlResponse(await renderDocument(request, body));
    } catch (err) {
      if (err instanceof NotFoundError) return notFoundPage(request);
      return htmlResponse(`<!doctype html><title>Error</title><pre>${esc((err as Error).stack)}</pre>`, 500);
    }
  }
  return url.pathname.startsWith('/api/') ? Response.json({ error: 'not_found' }, { status: 404 }) : notFoundPage(request);
}
