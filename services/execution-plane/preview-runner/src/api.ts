/**
 * Internal API of the preview runner (app network only; bearer token shared with the platform):
 *   POST /v1/previews                {tenant, changeSetId, source}  → preview (started or reused)
 *   GET  /v1/previews/lookup?tenant=&changeSetId=&commit=          → preview | 404
 *   GET  /v1/previews/:id                                          → preview | 404
 *   GET  /v1/previews/:id/logs                                     → {logs}
 *   POST /v1/previews/:id/stop                                     → preview
 *   GET  /healthz
 * Tenant scoping: every call names the tenant; a preview of another tenant is reported as not found.
 */
import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { SLUG_RE, type PreviewManager } from './manager.js';
import { validateSource, type PreviewSource } from './source.js';

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};
const sameToken = (a: string, b: string) => { const x = Buffer.from(a); const y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

function readBody(req: http.IncomingMessage, max = 64 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { size += c.length; if (size > max) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new Error('invalid JSON')); } });
    req.on('error', reject);
  });
}

export function parseStart(body: unknown): { tenant: string; changeSetId: string; source: PreviewSource; slug?: string; owner?: string } | string {
  const b = (body ?? {}) as Record<string, unknown>;
  const s = (b.source ?? {}) as Record<string, unknown>;
  if (typeof b.tenant !== 'string' || !b.tenant) return 'tenant is required';
  if (typeof b.changeSetId !== 'string' || !b.changeSetId || b.changeSetId.length > 200) return 'changeSetId is required';
  let source: PreviewSource;
  if (s.kind === 'integration') source = { kind: 'integration', tenant: b.tenant, workItem: String(s.workItem ?? ''), commit: String(s.commit ?? '') };
  else if (s.kind === 'git') source = { kind: 'git', url: String(s.url ?? ''), commit: String(s.commit ?? '') };
  else return 'source.kind must be integration or git';
  const bad = validateSource(source);
  if (bad) return bad;
  // optional path address /project/<slug>/ (slug = the project name; owner = the project, so one project keeps its slug)
  if (b.slug !== undefined && (typeof b.slug !== 'string' || !SLUG_RE.test(b.slug))) return 'slug must be lowercase letters, digits and dashes';
  if (b.owner !== undefined && (typeof b.owner !== 'string' || !b.owner || b.owner.length > 200)) return 'owner must be a non-empty string';
  return { tenant: b.tenant, changeSetId: b.changeSetId, source, ...(b.slug ? { slug: b.slug as string } : {}), ...(b.owner ? { owner: b.owner as string } : {}) };
}

export function createApiServer(m: PreviewManager, token: string): http.Server {
  return http.createServer((req, res) => {
    void (async () => {
      const u = new URL(req.url ?? '/', 'http://x');
      if (u.pathname === '/healthz') return json(res, 200, { ok: true });
      const auth = req.headers.authorization ?? '';
      if (!token || !auth.startsWith('Bearer ') || !sameToken(auth.slice(7), token)) return json(res, 401, { error: 'unauthorized' });
      const tenant = u.searchParams.get('tenant') ?? '';
      const own = (id: string) => { const p = m.get(id); return p && p.tenant === tenant ? p : undefined; };

      if (req.method === 'POST' && u.pathname === '/v1/previews') {
        const parsed = parseStart(await readBody(req));
        if (typeof parsed === 'string') return json(res, 400, { error: parsed });
        return json(res, 200, m.view(m.ensure(parsed)));
      }
      if (req.method === 'GET' && u.pathname === '/v1/previews/lookup') {
        const p = m.find(tenant, u.searchParams.get('changeSetId') ?? '', u.searchParams.get('commit') ?? '');
        if (!p) return json(res, 404, { error: 'not found' });
        m.touch(p.id); // the console polls this while its Preview pane is open: that counts as use
        return json(res, 200, m.view(p));
      }
      if (req.method === 'POST' && u.pathname === '/v1/previews/purge') {
        const b = ((await readBody(req)) ?? {}) as { changeSetIds?: unknown };
        const ids = Array.isArray(b.changeSetIds) ? b.changeSetIds.filter((x): x is string => typeof x === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(x)) : [];
        if (!tenant) return json(res, 400, { error: 'tenant is required' });
        return json(res, 200, await m.purgeChangeSets(tenant, ids));
      }
      const mm = /^\/v1\/previews\/([a-z0-9]{8,40})(\/logs|\/stop)?$/.exec(u.pathname);
      if (mm) {
        const p = own(mm[1]!);
        if (!p) return json(res, 404, { error: 'not found' });
        if (req.method === 'GET' && !mm[2]) return json(res, 200, m.view(p));
        if (req.method === 'GET' && mm[2] === '/logs') return json(res, 200, { logs: (await m.logs(p.id)).slice(-60_000) });
        if (req.method === 'POST' && mm[2] === '/stop') return json(res, 200, m.view((await m.stop(p.id))!));
      }
      return json(res, 404, { error: 'not found' });
    })().catch((e: unknown) => { if (!res.headersSent) json(res, 500, { error: (e as Error).message }); });
  });
}
