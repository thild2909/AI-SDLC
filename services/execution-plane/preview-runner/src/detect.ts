/**
 * Stack detection (pure over a small read-only FS view): which folder to run, which package manager, and the
 * install / build / start commands that make the app listen on PORT inside the preview container.
 *
 * Order: `.msn/preview.json` overrides → a package.json with scripts (root, then common app folders, then apps/*) →
 * a static site (index.html). Production builds are preferred over dev servers (no HMR, closer to what ships).
 * Commands run INSIDE the sandboxed container (the project's own code); nothing here runs on the runner host.
 */

export interface ProjectFs {
  read(path: string): string | null;
  exists(path: string): boolean;
  dirs(path: string): string[];
}

export interface PreviewPlan {
  /** folder of the app, relative to the source root ('' = root) */
  dir: string;
  /** folder where dependencies are installed (workspace root for monorepos) */
  installDir: string;
  install: string | null;
  build: string | null;
  start: string;
  port: number;
  framework: string;
  /** static sites: folder (relative to `dir`) served by the bundled static server */
  staticDir?: string;
}
export type Detection = { ok: true; plan: PreviewPlan } | { ok: false; reason: string };

export const DEFAULT_PORT = 3000;
/** Bundled static server (copied into the source tree as .msn-serve.mjs): `node .msn-serve.mjs <dir> <port>`. */
export const STATIC_SERVER_FILE = '.msn-serve.mjs';
const APP_DIRS = ['apps/web', 'apps/frontend', 'apps/app', 'apps/client', 'web', 'frontend', 'client', 'app', 'site', 'www', 'ui'];

interface Pkg { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; workspaces?: unknown; packageManager?: string }

const join = (...ps: string[]) => ps.filter(Boolean).join('/');
function pkgAt(fs: ProjectFs, dir: string): Pkg | null {
  const raw = fs.read(join(dir, 'package.json'));
  if (raw === null) return null;
  try { const p = JSON.parse(raw) as unknown; return p && typeof p === 'object' ? (p as Pkg) : null; } catch { return null; }
}
const runnable = (p: Pkg | null) => !!p?.scripts && ['build', 'start', 'dev', 'preview'].some((s) => typeof p.scripts![s] === 'string');

type Pm = 'npm' | 'pnpm' | 'yarn';
function pmOf(fs: ProjectFs, dir: string): Pm | null {
  if (fs.exists(join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.exists(join(dir, 'yarn.lock'))) return 'yarn';
  if (fs.exists(join(dir, 'package-lock.json')) || fs.exists(join(dir, 'npm-shrinkwrap.json'))) return 'npm';
  return null;
}
/**
 * The package manager binary. pnpm and yarn 1 are fetched with npx (npm honours HTTPS_PROXY = the egress proxy); the
 * pnpm major follows `packageManager` (default 9). Yarn berry (lockfile `__metadata`) needs corepack.
 */
function pmBin(fs: ProjectFs, installDir: string, pm: Pm): string {
  if (pm === 'npm') return 'npm';
  const declared = /^(pnpm|yarn)@(\d+)/.exec(pkgAt(fs, installDir)?.packageManager ?? '');
  if (pm === 'pnpm') return `npx --yes pnpm@${declared?.[1] === 'pnpm' ? declared[2] : '9'}`;
  const berry = (fs.read([installDir, 'yarn.lock'].filter(Boolean).join('/')) ?? '').includes('__metadata') || (declared?.[1] === 'yarn' && Number(declared[2]) >= 2);
  return berry ? 'corepack yarn' : 'npx --yes yarn@1';
}
const installCmd = (pm: Pm, bin: string, locked: boolean) =>
  pm === 'npm' ? (locked ? 'npm ci --no-audit --no-fund' : 'npm install --no-audit --no-fund')
    : pm === 'pnpm' ? `${bin} install ${locked ? '--frozen-lockfile' : '--no-frozen-lockfile'}`
      : `${bin} install`;
const runCmd = (bin: string, script: string) => `${bin} run ${script}`;
const BIN = (bin: string, args: string) => `npx --no-install ${bin} ${args}`;

/** The folder holding the dependency lockfile / workspace root (the app folder or one of its parents). */
function installRoot(fs: ProjectFs, dir: string): string {
  const parts = dir ? dir.split('/') : [];
  for (let i = parts.length; i >= 0; i--) {
    const d = parts.slice(0, i).join('/');
    if (pmOf(fs, d)) return d;
    if (i < parts.length && pkgAt(fs, d)?.workspaces) return d;
    if (fs.exists(join(d, 'pnpm-workspace.yaml'))) return d;
  }
  return dir;
}

function overrides(fs: ProjectFs): Detection | null {
  const raw = fs.read('.msn/preview.json');
  if (raw === null) return null;
  let o: Record<string, unknown>;
  try { o = JSON.parse(raw) as Record<string, unknown>; } catch { return { ok: false, reason: '.msn/preview.json is not valid JSON' }; }
  const str = (k: string) => (typeof o[k] === 'string' && (o[k] as string).trim() ? (o[k] as string).trim() : null);
  const dir = (str('dir') ?? '').replace(/^\.?\/+|\/+$/g, '');
  if (dir.split('/').includes('..')) return { ok: false, reason: '.msn/preview.json: dir must stay inside the repository' };
  const port = typeof o.port === 'number' && Number.isInteger(o.port) && o.port > 0 && o.port < 65536 ? o.port : DEFAULT_PORT;
  const staticDir = str('static');
  const start = str('start') ?? (staticDir !== null ? `node /app/${STATIC_SERVER_FILE} ${staticDir} ${port}` : null);
  if (!start) return { ok: false, reason: '.msn/preview.json needs "start" (a command listening on "port") or "static" (a folder to serve)' };
  return { ok: true, plan: { dir, installDir: str('installDir') ?? dir, install: str('install'), build: str('build'), start, port, framework: 'custom', ...(staticDir !== null ? { staticDir } : {}) } };
}

function nodePlan(fs: ProjectFs, dir: string, pkg: Pkg): Detection {
  const installDir = installRoot(fs, dir);
  const pm = pmOf(fs, installDir) ?? 'npm';
  const locked = pmOf(fs, installDir) !== null;
  const bin = pmBin(fs, installDir, pm);
  const RUN = { [pm]: (sc: string) => runCmd(bin, sc) } as Record<Pm, (sc: string) => string>;
  const s = pkg.scripts ?? {};
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const has = (d: string) => typeof deps[d] === 'string';
  const build = typeof s.build === 'string' ? RUN[pm]('build') : null;
  const install = installCmd(pm, bin, locked);
  const P = DEFAULT_PORT;
  const plan = (framework: string, start: string, b: string | null = build, extra: Partial<PreviewPlan> = {}): Detection =>
    ({ ok: true, plan: { dir, installDir, install, build: b, start, port: P, framework, ...extra } });

  if (has('next')) return plan('next', build ? BIN('next', `start -p ${P} -H 0.0.0.0`) : BIN('next', `dev -p ${P} -H 0.0.0.0`));
  if (has('nuxt')) return build ? plan('nuxt', 'node .output/server/index.mjs') : plan('nuxt', BIN('nuxt', `dev --host 0.0.0.0 --port ${P}`));
  if (has('astro')) return plan('astro', build ? BIN('astro', `preview --host 0.0.0.0 --port ${P}`) : BIN('astro', `dev --host 0.0.0.0 --port ${P}`));
  if (has('@remix-run/serve') && build && typeof s.start === 'string') return plan('remix', RUN[pm]('start'));
  if (has('react-scripts')) {
    return build ? plan('create-react-app', `node /app/${STATIC_SERVER_FILE} ${join(dir, 'build') || 'build'} ${P}`, build, { staticDir: 'build' }) : plan('create-react-app', RUN[pm]('start'), null);
  }
  if (has('vite')) {
    if (build) return plan(has('@sveltejs/kit') ? 'sveltekit' : 'vite', BIN('vite', `preview --host 0.0.0.0 --port ${P} --strictPort`));
    return plan('vite', BIN('vite', `--host 0.0.0.0 --port ${P} --strictPort`), null);
  }
  if (typeof s.start === 'string') return plan('node', RUN[pm]('start'));
  if (typeof s.preview === 'string' && build) return plan('node', RUN[pm]('preview'));
  if (typeof s.dev === 'string') return plan('node', RUN[pm]('dev'), null);
  return { ok: false, reason: `package.json in ${dir || 'the repository root'} has no start, preview or dev script` };
}

export function detect(fs: ProjectFs): Detection {
  const o = overrides(fs);
  if (o) return o;
  const candidates = ['', ...APP_DIRS, ...fs.dirs('apps').sort().map((d) => `apps/${d}`), ...fs.dirs('packages').sort().map((d) => `packages/${d}`)];
  const seen = new Set<string>();
  for (const dir of candidates) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const pkg = pkgAt(fs, dir);
    if (runnable(pkg)) return nodePlan(fs, dir, pkg!);
  }
  for (const dir of ['', 'public', 'dist', 'site', 'www', 'docs']) {
    if (fs.exists(join(dir, 'index.html'))) {
      return { ok: true, plan: { dir: '', installDir: '', install: null, build: null, start: `node /app/${STATIC_SERVER_FILE} ${dir || '.'} ${DEFAULT_PORT}`, port: DEFAULT_PORT, framework: 'static', staticDir: dir || '.' } };
    }
  }
  if (fs.exists('requirements.txt') || fs.exists('pyproject.toml')) {
    return { ok: false, reason: 'Python projects need a .msn/preview.json with the install and start commands (no automatic detection yet)' };
  }
  return { ok: false, reason: 'no runnable app found: add a package.json with a build/start/dev script, an index.html, or a .msn/preview.json' };
}

/**
 * Shell script run in the container: each phase prints a marker line (read back from the logs for the progress
 * shown in the console); the start command replaces the shell so the container lives as long as the app.
 */
export function containerScript(p: PreviewPlan): string {
  const q = (d: string) => `/app/${d}`.replace(/\/+$/, '') || '/app';
  const lines = ['set -e', 'mkdir -p "$HOME"', `echo '${PHASE_MARK}install'`];
  if (p.install) lines.push(`cd '${q(p.installDir)}'`, p.install);
  lines.push(`echo '${PHASE_MARK}build'`);
  if (p.build) lines.push(`cd '${q(p.dir)}'`, p.build);
  lines.push(`echo '${PHASE_MARK}start'`, `cd '${q(p.dir)}'`, `exec ${p.start}`);
  return lines.join('\n');
}
export const PHASE_MARK = '::msn-preview-phase::';

/** Last phase marker in the container logs. */
export function phaseOf(logs: string): 'install' | 'build' | 'start' | null {
  const i = logs.lastIndexOf(PHASE_MARK);
  if (i < 0) return null;
  const m = /^(install|build|start)/.exec(logs.slice(i + PHASE_MARK.length));
  return m ? (m[1] as 'install' | 'build' | 'start') : null;
}

/** Bundled static file server (SPA fallback to index.html, no directory listing, no path escape). */
export const STATIC_SERVER_SOURCE = `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve('/app', process.argv[2] || '.');
const port = Number(process.argv[3] || process.env.PORT || 3000);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm' };
http.createServer((req, res) => {
  let p = decodeURIComponent((req.url || '/').split('?')[0]);
  let f = path.resolve(root, '.' + p);
  if (!f.startsWith(root)) { res.writeHead(403); return res.end(); }
  try { if (fs.statSync(f).isDirectory()) f = path.join(f, 'index.html'); } catch {}
  if (!fs.existsSync(f)) f = path.join(root, 'index.html');
  fs.readFile(f, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': types[path.extname(f).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
}).listen(port, '0.0.0.0', () => console.log('static server on ' + port + ' serving ' + root));
`;
