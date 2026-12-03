import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createApiServer, parseStart } from '../src/api.js';
import { containerScript, detect, phaseOf, PHASE_MARK, type ProjectFs } from '../src/detect.js';
import type { ContainerSpec, ContainerState, DockerApi } from '../src/docker.js';
import { folderBytes, PreviewManager, slugify, writeOwnFile, type Preview } from '../src/manager.js';
import { ACCESS_COOKIE, ACCESS_PARAM, createProxyServer, gate, hostOnlyCookies, pathTarget, prefixHtml, prefixLocation, previewIdOf, slugCookie, slugSubject } from '../src/proxy.js';
import { folderFs, integrationRepo, refPart, validateSource } from '../src/source.js';
import { signAccess, verifyAccess } from '../src/token.js';

const memFs = (files: Record<string, string>): ProjectFs => ({
  read: (p) => files[p] ?? null,
  exists: (p) => p in files || Object.keys(files).some((f) => f.startsWith(`${p}/`)),
  dirs: (p) => [...new Set(Object.keys(files).filter((f) => f.startsWith(`${p}/`)).map((f) => f.slice(p.length + 1).split('/')[0]!).filter((x, _, a) => Object.keys(files).some((f) => f.startsWith(`${p}/${x}/`)) && a))],
});
const pkg = (o: object) => JSON.stringify(o);

describe('review fixes', () => {
  it('access redirects never leave the preview host', () => {
    const d = { domain: 'preview.example.com', secret: 'z'.repeat(40), now: () => 1000 * 1000, get: () => undefined, touch: () => undefined, consoleOrigin: 'https://c.example.com' };
    const tok = signAccess(d.secret, 'abcdefgh12', 5000);
    for (const url of [`/.//evil.com?${ACCESS_PARAM}=${tok}`, `//evil.com/x?${ACCESS_PARAM}=${tok}`, `/\\evil.com?${ACCESS_PARAM}=${tok}`]) {
      const g = gate(d as never, 'abcdefgh12.preview.example.com', url, undefined);
      expect(g.ok).toBe(false);
      const r = (g as { redirect?: string }).redirect!;
      expect(r.startsWith('/')).toBe(true);
      expect(r.startsWith('//')).toBe(false);
      expect(r.startsWith('/\\')).toBe(false);
    }
  });
  it('upstream cookies lose their Domain attribute', () => {
    expect(hostOnlyCookies(['a=1; Domain=.example.com; Path=/', 'b=2; path=/; domain=example.com; HttpOnly'])).toEqual(['a=1; Path=/', 'b=2; path=/; HttpOnly']);
    expect(hostOnlyCookies('domain=x; Path=/')).toEqual(['domain=x; Path=/']);
    expect(hostOnlyCookies(undefined)).toBeUndefined();
  });
  it('runner files are written without following planted symlinks; folder size', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-'));
    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, 'keep');
    const target = path.join(dir, 'serve.mjs');
    try { fs.symlinkSync(outside, target); } catch { /* no symlink rights (Windows): still checks the plain write */ }
    writeOwnFile(target, 'own');
    expect(fs.readFileSync(outside, 'utf8')).toBe('keep');
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe('own');
    expect(folderBytes(dir)).toBe(7);
    expect(folderBytes(dir, 2)).toBeGreaterThan(2);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('detect', () => {
  it('vite app: npm ci, build, vite preview on port 3000', () => {
    const d = detect(memFs({ 'package.json': pkg({ scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '5' } }), 'package-lock.json': '{}' }));
    expect(d).toEqual({ ok: true, plan: { dir: '', installDir: '', install: 'npm ci --no-audit --no-fund', build: 'npm run build', start: 'npx --no-install vite preview --host 0.0.0.0 --port 3000 --strictPort', port: 3000, framework: 'vite' } });
  });
  it('next app in a pnpm monorepo: install at the root, run in apps/web', () => {
    const d = detect(memFs({ 'package.json': pkg({ private: true }), 'pnpm-lock.yaml': '', 'pnpm-workspace.yaml': '', 'apps/web/package.json': pkg({ scripts: { build: 'next build', start: 'next start' }, dependencies: { next: '15' } }) }));
    expect(d.ok && d.plan).toMatchObject({ dir: 'apps/web', installDir: '', install: 'npx --yes pnpm@9 install --frozen-lockfile', build: 'npx --yes pnpm@9 run build', start: 'npx --no-install next start -p 3000 -H 0.0.0.0', framework: 'next' });
  });
  it('express-like app with a start script; dev-only app; CRA static build', () => {
    expect(detect(memFs({ 'package.json': pkg({ scripts: { start: 'node server.js' }, dependencies: { express: '4' } }), 'yarn.lock': '' }))).toMatchObject({ ok: true, plan: { start: 'npx --yes yarn@1 run start', install: 'npx --yes yarn@1 install', build: null, framework: 'node' } });
    expect(detect(memFs({ 'package.json': pkg({ scripts: { dev: 'node dev.js' } }) }))).toMatchObject({ ok: true, plan: { start: 'npm run dev', install: 'npm install --no-audit --no-fund' } });
    expect(detect(memFs({ 'package.json': pkg({ scripts: { build: 'react-scripts build' }, dependencies: { 'react-scripts': '5' } }) }))).toMatchObject({ ok: true, plan: { start: 'node /app/.msn-serve.mjs build 3000', framework: 'create-react-app' } });
  });
  it('package manager versions: packageManager pins pnpm; yarn berry uses corepack', () => {
    expect(detect(memFs({ 'package.json': pkg({ packageManager: 'pnpm@8.15.0', scripts: { start: 'x' } }), 'pnpm-lock.yaml': '' })))
      .toMatchObject({ ok: true, plan: { install: 'npx --yes pnpm@8 install --frozen-lockfile', start: 'npx --yes pnpm@8 run start' } });
    expect(detect(memFs({ 'package.json': pkg({ scripts: { start: 'x' } }), 'yarn.lock': '__metadata:\n  version: 6' }))).toMatchObject({ ok: true, plan: { install: 'corepack yarn install' } });
  });
  it('static site, overrides, and clear refusals', () => {
    expect(detect(memFs({ 'index.html': '<h1>x</h1>' }))).toMatchObject({ ok: true, plan: { framework: 'static', install: null, start: 'node /app/.msn-serve.mjs . 3000' } });
    expect(detect(memFs({ '.msn/preview.json': pkg({ dir: 'api', install: 'pip install -r requirements.txt', start: 'python app.py', port: 8000 }), 'requirements.txt': '' })))
      .toEqual({ ok: true, plan: { dir: 'api', installDir: 'api', install: 'pip install -r requirements.txt', build: null, start: 'python app.py', port: 8000, framework: 'custom' } });
    expect(detect(memFs({ '.msn/preview.json': pkg({ dir: '../x', start: 'y' }) }))).toMatchObject({ ok: false });
    expect(detect(memFs({ 'requirements.txt': '' }))).toMatchObject({ ok: false, reason: expect.stringContaining('.msn/preview.json') });
    expect(detect(memFs({ 'README.md': '' }))).toMatchObject({ ok: false });
  });
  it('container script marks phases and execs the app', () => {
    const s = containerScript({ dir: 'apps/web', installDir: '', install: 'npm ci', build: 'npm run build', start: 'npm start', port: 3000, framework: 'node' });
    expect(s.split('\n')).toEqual(['set -e', 'mkdir -p "$HOME"', `echo '${PHASE_MARK}install'`, "cd '/app'", 'npm ci', `echo '${PHASE_MARK}build'`, "cd '/app/apps/web'", 'npm run build', `echo '${PHASE_MARK}start'`, "cd '/app/apps/web'", 'exec npm start']);
    expect(phaseOf(`x\n${PHASE_MARK}install\n...\n${PHASE_MARK}build\nvite`)).toBe('build');
    expect(phaseOf('nothing')).toBeNull();
  });
});

describe('source', () => {
  it('maps work items like the harness and refuses unsafe input', () => {
    expect(refPart('wi/01:AB..')).toBe('wi_01_AB');
    expect(integrationRepo('/ws', 't1', 'wi_1')).toBe(path.join('/ws', 't1', '_wi', 'wi_1.git'));
    expect(validateSource({ kind: 'integration', tenant: '../x', workItem: 'w', commit: 'abcdef1' })).toBe('invalid tenant');
    expect(validateSource({ kind: 'integration', tenant: 't', workItem: 'w', commit: 'main' })).toBe('commit must be a hex sha');
    expect(validateSource({ kind: 'git', url: 'https://evil.example/x.git', commit: 'abcdef1' })).toMatch(/github/);
    expect(validateSource({ kind: 'git', url: 'https://github.com/acme/app.git', commit: 'abcdef1' })).toBeNull();
  });
  it('folder view stays inside its root', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pv-'));
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    fs.mkdirSync(path.join(root, 'apps', 'web'), { recursive: true });
    const v = folderFs(root);
    expect(v.read('package.json')).toBe('{}');
    expect(v.read('../etc/passwd')).toBeNull();
    expect(v.dirs('apps')).toEqual(['web']);
  });
});

describe('access tokens', () => {
  const secret = 's'.repeat(40);
  it('matches the platform (golden vector in platform/test/reviews-live-preview.test.ts)', () => {
    expect(signAccess('z'.repeat(40), 'abcdefgh12', 5000)).toBe('eyJwIjoiYWJjZGVmZ2gxMiIsImUiOjUwMDB9.FGoAOms2y7eYWOJAchKmcmRb4uOGMvcU7ttYi4K0seE');
    expect(verifyAccess('z'.repeat(40), 'eyJwIjoiYWJjZGVmZ2gxMiIsImUiOjUwMDB9.FGoAOms2y7eYWOJAchKmcmRb4uOGMvcU7ttYi4K0seE', 4999)).toEqual({ previewId: 'abcdefgh12', expiresAt: 5000 });
  });
  it('sign / verify / expire / tamper', () => {
    const t = signAccess(secret, 'abcdefgh12', 2000);
    expect(verifyAccess(secret, t, 1000)).toEqual({ previewId: 'abcdefgh12', expiresAt: 2000 });
    expect(verifyAccess(secret, t, 2001)).toBeNull();
    expect(verifyAccess('x'.repeat(40), t, 1000)).toBeNull();
    expect(verifyAccess(secret, t.replace(/^./, 'A'), 1000)).toBeNull();
  });
});

// ------------------------------------------------------------------ manager + proxy with a fake docker

class FakeDocker implements DockerApi {
  specs: ContainerSpec[] = []; removed: string[] = []; logsText = ''; state: ContainerState = { running: true, exitCode: null, ip: '127.0.0.1', status: 'running' };
  async create(s: ContainerSpec) { this.specs.push(s); return `c${this.specs.length}`; }
  async start() {}
  async inspect(id: string) { return this.removed.includes(id) ? null : this.state; }
  async logs() { return this.logsText; }
  async remove(id: string) { this.removed.push(id); }
  async listByLabel() { return ['old1']; }
}
const wait = async (f: () => boolean, ms = 2000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 5)); } };

describe('PreviewManager', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pvm-'));
  const cfg = { root, workspaceRoot: '/ws', image: 'agent:1', network: 'sandbox', proxyUrl: 'http://egress:3128', uid: 10001, memoryMb: 1024, cpus: 1, pids: 256, maxActive: 2, idleMs: 60_000, maxLifeMs: 600_000, buildTimeoutMs: 60_000, pollMs: 1 };
  const src = { kind: 'integration' as const, tenant: 't1', workItem: 'wi1', commit: 'abcdef1' };
  const mk = (docker: FakeDocker, probe = async () => true, files: Record<string, string> = { 'package.json': pkg({ scripts: { start: 'node s.js' } }) }) =>
    new PreviewManager(cfg, { docker, probe, folderFs, materialize: async (_s, dest) => { fs.mkdirSync(dest, { recursive: true }); for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dest, f), c); } });

  it('path address: a project keeps its slug across commits; another project of the same name gets a suffixed one', async () => {
    const m = mk(new FakeDocker());
    expect(slugify('Food Link — Đặt món!')).toBe('food-link-dat-mon');
    const a = m.ensure({ tenant: 't1', changeSetId: 'cs1', source: src, slug: 'foodlink', owner: 'p1' });
    expect(a.slug).toBe('foodlink');
    expect(m.bySlugOf('foodlink')).toBe(a);
    const b = m.ensure({ tenant: 't1', changeSetId: 'cs2', source: { ...src, commit: 'abcdef2' }, slug: 'foodlink', owner: 'p1' });
    expect(b.slug).toBe('foodlink');
    expect(m.bySlugOf('foodlink')).toBe(b); // the latest one started
    const c = m.ensure({ tenant: 't1', changeSetId: 'cs3', source: { ...src, commit: 'abcdef3' }, slug: 'foodlink', owner: 'p2' });
    expect(c.slug).toMatch(/^foodlink-[0-9a-f]{6}$/);
    expect(m.view(c).slug).toBe(c.slug);
    for (const p of [a, b, c]) await m.stop(p.id);
  });

  it('installs → builds → starts → ready; reuses the same commit; hardened container', async () => {
    const docker = new FakeDocker();
    const m = mk(docker);
    const p = m.ensure({ tenant: 't1', changeSetId: 'cs1', source: src });
    expect(p.status).toBe('preparing');
    await wait(() => docker.specs.length === 1);
    await wait(() => p.status === 'installing');
    docker.logsText = `${PHASE_MARK}install\n${PHASE_MARK}build\n${PHASE_MARK}start\nlistening`;
    await wait(() => p.status === 'ready');
    expect(p.target).toEqual({ host: '127.0.0.1', port: 3000 });
    const spec = docker.specs[0]!;
    expect(spec).toMatchObject({ image: 'agent:1', network: 'sandbox', user: '10001:10001', memoryMb: 1024, labels: { 'msn.preview': p.id } });
    expect(spec.env).toMatchObject({ PORT: '3000', HTTPS_PROXY: 'http://egress:3128' });
    expect(spec.binds[0]).toMatch(/:\/app:rw$/);
    expect(fs.existsSync(path.join(root, p.id, 'src', '.msn-serve.mjs'))).toBe(true);
    expect(m.ensure({ tenant: 't1', changeSetId: 'cs1', source: src }).id).toBe(p.id);
    expect(m.find('t1', 'cs1', 'abcdef1')?.id).toBe(p.id);
    await m.stop(p.id);
    expect(p.status).toBe('stopped');
    expect(docker.removed).toContain('c1');
    expect(fs.existsSync(path.join(root, p.id))).toBe(false);
    expect(m.ensure({ tenant: 't1', changeSetId: 'cs1', source: src }).id).not.toBe(p.id); // stopped ⇒ a fresh one
  });

  it('a failing build reports the step and keeps the log tail', async () => {
    const docker = new FakeDocker();
    const m = mk(docker);
    const p = m.ensure({ tenant: 't1', changeSetId: 'cs2', source: src });
    await wait(() => p.status === 'installing');
    docker.logsText = `${PHASE_MARK}install\n${PHASE_MARK}build\nerror TS2304`;
    docker.state = { running: false, exitCode: 2, ip: null, status: 'exited' };
    await wait(() => p.status === 'failed');
    expect(p.error).toBe('the build step failed (exit code 2)');
    expect(p.logs).toContain('error TS2304');
  });

  it('undetectable projects fail without starting a container; capacity stops the least recently used', async () => {
    const docker = new FakeDocker();
    const bad = mk(docker, async () => true, { 'README.md': 'hi' });
    const p = bad.ensure({ tenant: 't1', changeSetId: 'cs3', source: src });
    await wait(() => p.status === 'failed');
    expect(docker.specs).toHaveLength(0);

    const d2 = new FakeDocker();
    const m = mk(d2, async () => false);
    const a = m.ensure({ tenant: 't1', changeSetId: 'a', source: src });
    const b = m.ensure({ tenant: 't1', changeSetId: 'b', source: src });
    await wait(() => d2.specs.length === 2);
    const c = m.ensure({ tenant: 't1', changeSetId: 'c', source: src });
    await wait(() => d2.specs.length === 3);
    expect([a.status, b.status, c.status].filter((s) => s === 'stopped')).toHaveLength(1);
    for (const x of [a, b, c]) await m.stop(x.id);
  });

  it('purgeChangeSets stops and forgets every preview of the change sets, only for that tenant', async () => {
    const docker = new FakeDocker();
    const m = mk(docker);
    const a = m.ensure({ tenant: 't1', changeSetId: 'px1', source: src });
    const b = m.ensure({ tenant: 't1', changeSetId: 'px1', source: { ...src, commit: 'bbbbbb2' } });
    const other = m.ensure({ tenant: 't2', changeSetId: 'px1', source: src });
    await wait(() => docker.specs.length >= 2);
    const r = await m.purgeChangeSets('t1', ['px1']);
    expect(r.previews).toBe(2);
    expect(m.get(a.id)).toBeUndefined();
    expect(m.get(b.id)).toBeUndefined();
    expect(fs.existsSync(path.join(root, a.id))).toBe(false);
    expect(m.get(other.id)).toBeDefined(); // another tenant's preview of the same change set id is untouched
    await m.stop(other.id);
  });

  it('sweep stops idle previews; orphan cleanup removes leftovers', async () => {
    let t = 1_000_000;
    const docker = new FakeDocker();
    const m = new PreviewManager(cfg, { docker, probe: async () => true, folderFs, now: () => t,
      materialize: async (_s, dest) => { fs.mkdirSync(dest, { recursive: true }); fs.writeFileSync(path.join(dest, 'index.html'), 'x'); } });
    docker.logsText = `${PHASE_MARK}start`;
    const p = m.ensure({ tenant: 't1', changeSetId: 'idle', source: src });
    await wait(() => p.status === 'ready');
    t += 61_000;
    await m.sweep();
    expect(p.status).toBe('stopped');
    expect(await m.cleanupOrphans()).toBe(1);
  });
});

describe('proxy', () => {
  const secret = 'k'.repeat(40);
  const domain = 'preview.example.dev';
  const servers: http.Server[] = [];
  afterAll(() => { for (const s of servers) s.close(); });

  it('parses preview hosts', () => {
    expect(previewIdOf('abcdefgh12.preview.example.dev:443', domain)).toBe('abcdefgh12');
    expect(previewIdOf('evil.com', domain)).toBeNull();
    expect(previewIdOf('a.b.preview.example.dev', domain)).toBeNull();
  });

  it('token → cookie → forwarded with Host rewritten, framing allowed for the console only', async () => {
    const seen: http.IncomingHttpHeaders[] = [];
    const app = http.createServer((req, res) => { seen.push(req.headers); res.writeHead(200, { 'x-frame-options': 'DENY', 'content-type': 'text/plain' }); res.end(`hello ${req.url}`); });
    servers.push(app);
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', () => r()));
    const port = (app.address() as AddressInfo).port;
    const preview = { id: 'abcdefgh12', status: 'ready', target: { host: '127.0.0.1', port } } as unknown as Preview;
    const touched: string[] = [];
    const proxy = createProxyServer({ domain, consoleOrigin: 'https://console.example.dev', secret, get: (id) => (id === preview.id ? preview : undefined), touch: (id) => touched.push(id) });
    servers.push(proxy);
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
    const pport = (proxy.address() as AddressInfo).port;
    const get = (p: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: pport, path: p, headers: { host: `abcdefgh12.${domain}`, ...headers } }, (res) => {
        let body = ''; res.on('data', (c: Buffer) => { body += c.toString(); }); res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }).on('error', reject);
    });

    expect((await get('/')).status).toBe(401);
    const tok = signAccess(secret, 'abcdefgh12', Math.floor(Date.now() / 1000) + 600);
    const r1 = await get(`/dash?x=1&__msn_access=${tok}`);
    expect(r1.status).toBe(302);
    expect(r1.headers.location).toBe('/dash?x=1');
    expect(String(r1.headers['set-cookie'])).toMatch(/__msn_preview=.*HttpOnly; Secure; SameSite=Lax/);
    const r2 = await get('/dash?x=1', { cookie: `${ACCESS_COOKIE}=${tok}; theme=dark` });
    expect(r2.status).toBe(200);
    expect(r2.body).toBe('hello /dash?x=1');
    expect(r2.headers['x-frame-options']).toBeUndefined();
    expect(r2.headers['content-security-policy']).toBe('frame-ancestors https://console.example.dev');
    expect(seen[0]!.host).toBe(`localhost:${port}`);
    expect(seen[0]!.cookie).toBe('theme=dark');
    expect(touched).toEqual(['abcdefgh12']);
    const other = signAccess(secret, 'zzzzzzzz99', Math.floor(Date.now() / 1000) + 600);
    expect((await get('/', { cookie: `${ACCESS_COOKIE}=${other}` })).status).toBe(401);
  });

  it('path address /project/<slug>/: prefix stripped for the app, put back in HTML and redirects; console cookies never forwarded', async () => {
    const seen: { url: string; headers: http.IncomingHttpHeaders }[] = [];
    const app = http.createServer((req, res) => {
      seen.push({ url: req.url ?? '', headers: req.headers });
      if (req.url === '/login') { res.writeHead(302, { location: '/home' }); res.end(); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><head><script src="/assets/app.js"></script><link href="//cdn.x/a.css"></head><body><a href="/about">a</a><form action="/api/save"></form></body></html>');
    });
    servers.push(app);
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', () => r()));
    const port = (app.address() as AddressInfo).port;
    const preview = { id: 'abcdefgh12', tenant: 't1', slug: 'foodlink', status: 'ready', target: { host: '127.0.0.1', port } } as unknown as Preview;
    const proxy = createProxyServer({ domain, consoleOrigin: 'https://console.example.dev', secret, get: () => undefined, bySlug: (s) => (s === 'foodlink' ? preview : undefined), touch: () => undefined });
    servers.push(proxy);
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
    const pport = (proxy.address() as AddressInfo).port;
    const get = (p: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: pport, path: p, headers: { host: 'sdlc.example.dev', ...headers } }, (res) => {
        let body = ''; res.on('data', (c: Buffer) => { body += c.toString(); }); res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      }).on('error', reject);
    });
    expect((await get('/project/foodlink/')).status).toBe(401);
    expect((await get('/project/nothere/')).status).toBe(404);
    const tok = signAccess(secret, slugSubject('foodlink', 't1'), Math.floor(Date.now() / 1000) + 600);
    const r1 = await get(`/project/foodlink/?__msn_access=${tok}`);
    expect(r1.status).toBe(302);
    expect(r1.headers.location).toBe('/project/foodlink/');
    expect(String(r1.headers['set-cookie'])).toMatch(/^__msn_pv_foodlink=.*; Path=\/; .*HttpOnly; Secure; SameSite=Lax/);
    // a token of another tenant's slug does not open it
    const foreign = signAccess(secret, slugSubject('foodlink', 't2'), Math.floor(Date.now() / 1000) + 600);
    expect((await get(`/project/foodlink/?__msn_access=${foreign}`)).status).toBe(401);
    const cookie = `${slugCookie('foodlink')}=${tok}; msn_session=SECRET; theme=dark`;
    expect((await get('/project/foodlink', { cookie })).headers.location).toBe('/project/foodlink/');
    const r2 = await get('/project/foodlink/', { cookie });
    expect(r2.status).toBe(200);
    expect(r2.body).toContain('src="/project/foodlink/assets/app.js"');
    expect(r2.body).toContain('href="/project/foodlink/about"');
    expect(r2.body).toContain('action="/project/foodlink/api/save"');
    expect(r2.body).toContain('href="//cdn.x/a.css"');
    expect(Number(r2.headers['content-length'])).toBe(Buffer.byteLength(r2.body));
    expect(seen[0]!.url).toBe('/');
    expect(seen[0]!.headers.cookie).toBe('theme=dark');
    expect(seen[0]!.headers['x-forwarded-prefix']).toBe('/project/foodlink');
    expect((await get('/project/foodlink/login', { cookie })).headers.location).toBe('/project/foodlink/home');
  });

  it('path helpers', () => {
    expect(pathTarget('/project/foodlink/a/b?x=1')).toEqual({ slug: 'foodlink', rest: '/a/b?x=1', bare: false });
    expect(pathTarget('/project/foodlink')).toEqual({ slug: 'foodlink', rest: '/', bare: true });
    expect(pathTarget('/project/../etc')).toBeNull();
    expect(prefixHtml(`<img src="/project/foodlink/x.png"><img src='/y.png'>`, '/project/foodlink')).toBe(`<img src="/project/foodlink/x.png"><img src='/project/foodlink/y.png'>`);
    expect(prefixLocation('http://localhost:3000/x', '/project/f', 3000)).toBe('/project/f/x');
    expect(prefixLocation('https://evil.com/x', '/project/f', 3000)).toBe('https://evil.com/x');
  });

  it('starting previews answer 503 with auto refresh', () => {
    const tok = signAccess(secret, 'abcdefgh12', 2_000_000_000);
    const g = gate({ domain, consoleOrigin: 'x', secret, get: () => ({ status: 'building', target: null }) as unknown as Preview, touch: () => undefined },
      `abcdefgh12.${domain}`, '/', `${ACCESS_COOKIE}=${tok}`);
    expect(g).toMatchObject({ ok: false, status: 503, refresh: true });
  });
});

describe('api', () => {
  it('validates start requests', () => {
    expect(parseStart({ tenant: 't', changeSetId: 'cs', source: { kind: 'integration', workItem: 'wi', commit: 'abcdef1' } })).toMatchObject({ source: { kind: 'integration', tenant: 't' } });
    expect(parseStart({ tenant: 't', changeSetId: 'cs', source: { kind: 'docker', commit: 'abcdef1' } })).toBe('source.kind must be integration or git');
    expect(parseStart({ changeSetId: 'cs' })).toBe('tenant is required');
    expect(parseStart({ tenant: 't', changeSetId: 'cs', slug: 'foodlink', owner: 't:p1', source: { kind: 'integration', workItem: 'wi', commit: 'abcdef1' } })).toMatchObject({ slug: 'foodlink', owner: 't:p1' });
    expect(parseStart({ tenant: 't', changeSetId: 'cs', slug: '../x', source: { kind: 'integration', workItem: 'wi', commit: 'abcdef1' } })).toMatch(/slug/);
  });
  it('requires the bearer token and scopes by tenant', async () => {
    const docker = new FakeDocker();
    const m = new PreviewManager({ root: fs.mkdtempSync(path.join(os.tmpdir(), 'pva-')), workspaceRoot: '/ws', image: 'i', network: 'n', proxyUrl: null, uid: 1, memoryMb: 1, cpus: 1, pids: 1, maxActive: 3, idleMs: 1e6, maxLifeMs: 1e7, buildTimeoutMs: 1e6, pollMs: 5 },
      { docker, probe: async () => false, folderFs, materialize: async (_s, d) => { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'index.html'), 'x'); } });
    const s = createApiServer(m, 'tok'.repeat(10));
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    const port = (s.address() as AddressInfo).port;
    const call = (method: string, p: string, body?: unknown, token = 'tok'.repeat(10)) => fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    expect((await call('GET', '/v1/previews/lookup?tenant=t', undefined, 'wrong')).status).toBe(401);
    const started = await (await call('POST', '/v1/previews', { tenant: 't', changeSetId: 'cs', source: { kind: 'integration', workItem: 'wi', commit: 'abcdef1' } })).json() as { id: string; status: string };
    expect(started.status).toBe('preparing');
    expect((await call('GET', `/v1/previews/${started.id}?tenant=t`)).status).toBe(200);
    expect((await call('GET', `/v1/previews/${started.id}?tenant=other`)).status).toBe(404);
    expect((await call('GET', '/v1/previews/lookup?tenant=t&changeSetId=cs&commit=abcdef1')).status).toBe(200);
    const stopped = await (await call('POST', `/v1/previews/${started.id}/stop?tenant=t`)).json() as { status: string };
    expect(stopped.status).toBe('stopped');
    s.close();
  });
});
