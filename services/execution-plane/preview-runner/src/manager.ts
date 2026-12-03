/**
 * Preview lifecycle: one preview per (tenant, change set, commit). preparing (source) → installing → building →
 * starting → ready, or failed with the reason and the log tail. Previews idle for `idleMs` or older than `maxLifeMs`
 * are stopped (container and files removed); at most `maxActive` run at once (the least recently used is stopped).
 * State lives in memory: on start the runner removes containers left over by a previous process.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { containerScript, detect, phaseOf, STATIC_SERVER_FILE, STATIC_SERVER_SOURCE, type PreviewPlan, type ProjectFs } from './detect.js';
import type { DockerApi } from './docker.js';
import type { PreviewSource } from './source.js';

export type PreviewStatus = 'preparing' | 'installing' | 'building' | 'starting' | 'ready' | 'failed' | 'stopped';
const ACTIVE: readonly PreviewStatus[] = ['preparing', 'installing', 'building', 'starting', 'ready'];

export interface Preview {
  id: string; key: string; tenant: string; changeSetId: string; commit: string; status: PreviewStatus;
  /** path address `/project/<slug>/` on the console host (null: subdomain only) */
  slug: string | null;
  framework: string | null; error: string | null; createdAt: number; updatedAt: number; lastAccessAt: number; readyAt: number | null;
  containerId: string | null; target: { host: string; port: number } | null; logs: string; plan: PreviewPlan | null;
}
export interface PreviewView {
  id: string; changeSetId: string; commit: string; status: PreviewStatus; framework: string | null; error: string | null;
  createdAt: string; updatedAt: string; readyAt: string | null; expiresAt: string | null; slug: string | null;
}

/** `<project name>` → a URL path segment: lowercase ASCII letters / digits / dashes (diacritics dropped), ≤ 40 chars. */
export function slugify(name: string): string {
  const s = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[đĐ]/g, 'd').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
  return s || 'app';
}
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

export interface ManagerConfig {
  root: string; workspaceRoot: string; image: string; network: string; proxyUrl: string | null; uid: number;
  memoryMb: number; cpus: number; pids: number; maxActive: number; idleMs: number; maxLifeMs: number; buildTimeoutMs: number; pollMs: number;
  /** disk quota of one preview folder (source + dependencies + build output + caches), checked by `sweep`; 0 = none. */
  maxDiskMb?: number;
}
export interface ManagerDeps {
  docker: DockerApi;
  materialize(source: PreviewSource, dest: string): Promise<void>;
  folderFs(root: string): ProjectFs;
  probe?(host: string, port: number): Promise<boolean>;
  now?(): number;
  log?(msg: string, data?: Record<string, unknown>): void;
}

export const previewKey = (tenant: string, changeSetId: string, commit: string) => createHash('sha256').update(`${tenant}\n${changeSetId}\n${commit}`).digest('hex');
/** Subdomain-safe random id (lowercase, 20 chars). */
const newId = () => randomBytes(15).toString('base64url').toLowerCase().replace(/[^a-z0-9]/g, 'x').slice(0, 20);

export function httpProbe(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/', timeout: 3000, headers: { host: `localhost:${port}` } }, (res) => { res.resume(); resolve(true); });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

/**
 * Bytes under `dir`, not following symlinks; stops counting past `cap` (the caller only needs "over the quota or not").
 */
export function folderBytes(dir: string, cap = Number.POSITIVE_INFINITY): number {
  let total = 0;
  const stack = [dir];
  while (stack.length && total <= cap) {
    const d = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) stack.push(f);
      else if (e.isFile()) { try { total += fs.lstatSync(f).size; } catch { /* gone */ } }
    }
  }
  return total;
}

/**
 * Writes a runner-owned file inside the checked-out source without following anything the repository planted there:
 * an existing entry (file, folder or symlink) is removed first, and the file is created exclusively.
 */
export function writeOwnFile(file: string, content: string): void {
  fs.rmSync(file, { recursive: true, force: true });
  fs.writeFileSync(file, content, { flag: 'wx', mode: 0o644 });
}

export class PreviewManager {
  private readonly byId = new Map<string, Preview>();
  private readonly byKey = new Map<string, string>();
  /** slug → the preview it shows (the latest one started for its owner); slug → owner (`<tenant>:<project>`) */
  private readonly bySlug = new Map<string, string>();
  private readonly slugOwner = new Map<string, string>();
  private readonly now: () => number;
  private readonly probe: (host: string, port: number) => Promise<boolean>;

  constructor(private readonly cfg: ManagerConfig, private readonly d: ManagerDeps) {
    this.now = d.now ?? Date.now;
    this.probe = d.probe ?? httpProbe;
  }

  view(p: Preview): PreviewView {
    const iso = (n: number | null) => (n === null ? null : new Date(n).toISOString());
    const expires = ACTIVE.includes(p.status) ? Math.min(p.lastAccessAt + this.cfg.idleMs, p.createdAt + this.cfg.maxLifeMs) : null;
    return { id: p.id, changeSetId: p.changeSetId, commit: p.commit, status: p.status, framework: p.framework, error: p.error,
      createdAt: iso(p.createdAt)!, updatedAt: iso(p.updatedAt)!, readyAt: iso(p.readyAt), expiresAt: iso(expires), slug: p.slug };
  }
  get(id: string): Preview | undefined { return this.byId.get(id); }
  /** The preview shown at `/project/<slug>/`. */
  bySlugOf(slug: string): Preview | undefined { const id = this.bySlug.get(slug); return id ? this.byId.get(id) : undefined; }

  /** The slug of an owner: the base name, or — taken by another owner — the base with a short owner hash. */
  private claimSlug(base: string, owner: string): string {
    const b = SLUG_RE.test(base) ? base : slugify(base);
    const other = this.slugOwner.get(b);
    const slug = !other || other === owner ? b : `${b.slice(0, 40)}-${createHash('sha256').update(owner).digest('hex').slice(0, 6)}`;
    this.slugOwner.set(slug, owner);
    return slug;
  }
  find(tenant: string, changeSetId: string, commit: string): Preview | undefined {
    const id = this.byKey.get(previewKey(tenant, changeSetId, commit));
    return id ? this.byId.get(id) : undefined;
  }
  /** Marks a preview as used (keeps it alive). */
  touch(id: string) { const p = this.byId.get(id); if (p) p.lastAccessAt = this.now(); }

  /** Returns the preview of this commit, starting one when there is none (or the last one failed / was stopped). */
  ensure(req: { tenant: string; changeSetId: string; source: PreviewSource; slug?: string; owner?: string }): Preview {
    const key = previewKey(req.tenant, req.changeSetId, req.source.commit);
    const existing = this.byKey.get(key);
    const cur = existing ? this.byId.get(existing) : undefined;
    const slug = req.slug ? this.claimSlug(req.slug, `${req.tenant}:${req.owner ?? req.changeSetId}`) : null;
    if (cur && ACTIVE.includes(cur.status)) {
      this.touch(cur.id);
      if (slug) { cur.slug = slug; this.bySlug.set(slug, cur.id); }
      return cur;
    }
    if (cur) this.forget(cur);
    const t = this.now();
    const p: Preview = { id: newId(), key, tenant: req.tenant, changeSetId: req.changeSetId, commit: req.source.commit, status: 'preparing', slug, framework: null, error: null,
      createdAt: t, updatedAt: t, lastAccessAt: t, readyAt: null, containerId: null, target: null, logs: '', plan: null };
    this.byId.set(p.id, p); this.byKey.set(key, p.id);
    if (slug) this.bySlug.set(slug, p.id);
    void this.run(p, req.source).catch((e: unknown) => this.fail(p, (e as Error).message));
    return p;
  }

  async stop(id: string, reason = 'stopped'): Promise<Preview | undefined> {
    const p = this.byId.get(id);
    if (!p) return undefined;
    if (p.containerId) {
      try { p.logs = (await this.d.docker.logs(p.containerId, 300)) || p.logs; } catch { /* keep the last logs */ }
      await this.d.docker.remove(p.containerId).catch((e: unknown) => this.d.log?.('preview: remove failed', { id, err: (e as Error).message }));
      p.containerId = null;
    }
    fs.rmSync(this.dir(p), { recursive: true, force: true });
    if (ACTIVE.includes(p.status)) { p.status = 'stopped'; p.error = p.error ?? (reason === 'stopped' ? null : reason); }
    p.target = null; p.updatedAt = this.now();
    return p;
  }

  async logs(id: string): Promise<string> {
    const p = this.byId.get(id);
    if (!p) return '';
    if (p.containerId) { try { p.logs = await this.d.docker.logs(p.containerId, 400); } catch { /* last known */ } }
    return p.logs;
  }

  /** Idle / too old ⇒ stopped; finished previews are forgotten after an hour; exited apps ⇒ failed. */
  async sweep(): Promise<void> {
    const t = this.now();
    for (const p of [...this.byId.values()]) {
      if (ACTIVE.includes(p.status)) {
        if (t - p.createdAt > this.cfg.maxLifeMs) await this.stop(p.id, 'reached the maximum lifetime');
        else if (p.status === 'ready' && t - p.lastAccessAt > this.cfg.idleMs) await this.stop(p.id, 'idle');
        else if (this.overQuota(p, t)) await this.fail(p, `used more than ${this.cfg.maxDiskMb} MB of disk`);
        else if (p.status === 'ready' && p.containerId) {
          const st = await this.d.docker.inspect(p.containerId).catch(() => null);
          if (!st || !st.running) await this.fail(p, `the app stopped (exit code ${st?.exitCode ?? '?'})`);
        }
      } else if (t - p.updatedAt > 60 * 60_000) this.forget(p);
    }
  }

  /**
   * Project deletion: stops and forgets every preview of these change sets (any commit), removes their source dirs and
   * any container still labelled with one of them (also ones a previous runner process left behind).
   */
  async purgeChangeSets(tenant: string, changeSetIds: string[]): Promise<{ previews: number; containers: number }> {
    const ids = new Set(changeSetIds);
    let previews = 0;
    for (const p of [...this.byId.values()]) {
      if (p.tenant !== tenant || !ids.has(p.changeSetId)) continue;
      await this.stop(p.id);
      this.forget(p);
      previews++;
    }
    let containers = 0;
    for (const cs of ids) {
      for (const id of await this.d.docker.listByLabel(`msn.preview.change_set=${cs}`)) { await this.d.docker.remove(id).catch(() => undefined); containers++; }
    }
    return { previews, containers };
  }

  /** Removes containers a previous runner process left behind. */
  async cleanupOrphans(): Promise<number> {
    const ids = await this.d.docker.listByLabel('msn.preview');
    for (const id of ids) await this.d.docker.remove(id).catch(() => undefined);
    return ids.length;
  }

  private readonly diskCheckedAt = new Map<string, number>();
  /** Disk quota, checked at most every 2 minutes per preview (walking node_modules is not free). */
  private overQuota(p: Preview, t: number): boolean {
    const max = this.cfg.maxDiskMb ?? 0;
    if (!max || t - (this.diskCheckedAt.get(p.id) ?? 0) < 120_000) return false;
    this.diskCheckedAt.set(p.id, t);
    const cap = max * 1024 * 1024;
    return folderBytes(this.dir(p), cap) > cap;
  }

  private dir(p: Preview) { return path.join(this.cfg.root, p.id); }
  private forget(p: Preview) {
    this.diskCheckedAt.delete(p.id); this.byId.delete(p.id); if (this.byKey.get(p.key) === p.id) this.byKey.delete(p.key);
    if (p.slug && this.bySlug.get(p.slug) === p.id) this.bySlug.delete(p.slug); fs.rmSync(this.dir(p), { recursive: true, force: true }); }
  private set(p: Preview, status: PreviewStatus) { if (p.status !== status) { p.status = status; p.updatedAt = this.now(); } }
  private async fail(p: Preview, error: string) {
    if (p.status === 'stopped' || p.status === 'failed') return;
    p.error = error;
    if (p.containerId) {
      try { p.logs = (await this.d.docker.logs(p.containerId, 300)) || p.logs; } catch { /* keep */ }
      await this.d.docker.remove(p.containerId).catch(() => undefined);
      p.containerId = null;
    }
    p.target = null;
    this.set(p, 'failed');
    this.d.log?.('preview failed', { id: p.id, changeSetId: p.changeSetId, error });
  }
  private async makeRoom(except: string) {
    const active = [...this.byId.values()].filter((x) => x.id !== except && ACTIVE.includes(x.status)).sort((a, b) => a.lastAccessAt - b.lastAccessAt);
    while (active.length >= this.cfg.maxActive) await this.stop(active.shift()!.id, 'stopped to make room for a newer preview');
  }

  private async run(p: Preview, source: PreviewSource) {
    const src = path.join(this.dir(p), 'src');
    fs.rmSync(this.dir(p), { recursive: true, force: true });
    await this.d.materialize(source, src);
    if (p.status !== 'preparing') return; // stopped meanwhile
    const det = detect(this.d.folderFs(src));
    if (!det.ok) return this.fail(p, det.reason);
    p.plan = det.plan; p.framework = det.plan.framework;
    writeOwnFile(path.join(src, STATIC_SERVER_FILE), STATIC_SERVER_SOURCE);
    fs.rmSync(path.join(src, '.cache'), { recursive: true, force: true }); // never a planted symlink
    fs.mkdirSync(path.join(src, '.cache'));
    await this.makeRoom(p.id);
    const port = det.plan.port;
    const proxy: Record<string, string> = this.cfg.proxyUrl ? { HTTP_PROXY: this.cfg.proxyUrl, HTTPS_PROXY: this.cfg.proxyUrl, http_proxy: this.cfg.proxyUrl, https_proxy: this.cfg.proxyUrl, NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost,127.0.0.1' } : {};
    p.containerId = await this.d.docker.create({
      name: `msn-preview-${p.id}`, image: this.cfg.image, cmd: ['sh', '-c', containerScript(det.plan)], workingDir: '/app', user: `${this.cfg.uid}:${this.cfg.uid}`,
      labels: { 'msn.preview': p.id, 'msn.preview.change_set': p.changeSetId },
      env: {
        PORT: String(port), HOST: '0.0.0.0', HOSTNAME: '0.0.0.0', NITRO_PORT: String(port), NITRO_HOST: '0.0.0.0', CI: 'true', HOME: '/tmp/home',
        npm_config_cache: '/app/.cache/npm', npm_config_update_notifier: 'false', npm_config_store_dir: '/app/.cache/pnpm', COREPACK_HOME: '/app/.cache/corepack',
        COREPACK_ENABLE_DOWNLOAD_PROMPT: '0', YARN_CACHE_FOLDER: '/app/.cache/yarn', NEXT_TELEMETRY_DISABLED: '1', ASTRO_TELEMETRY_DISABLED: '1', ...proxy,
      },
      network: this.cfg.network, binds: [`${src}:/app:rw`], tmpfs: { '/tmp': 'rw,nosuid,nodev,size=512m' },
      memoryMb: this.cfg.memoryMb, cpus: this.cfg.cpus, pids: this.cfg.pids,
    });
    if (p.status !== 'preparing') { await this.d.docker.remove(p.containerId).catch(() => undefined); p.containerId = null; return; }
    await this.d.docker.start(p.containerId);
    this.set(p, 'installing');

    const deadline = this.now() + this.cfg.buildTimeoutMs;
    const live = () => ACTIVE.includes(p.status) && p.status !== 'ready';
    while (live()) {
      await new Promise((r) => setTimeout(r, this.cfg.pollMs));
      if (!p.containerId || !live()) return;
      const st = await this.d.docker.inspect(p.containerId);
      p.logs = await this.d.docker.logs(p.containerId, 400).catch(() => p.logs);
      if (!st || !st.running) return this.fail(p, `the ${phaseLabel(phaseOf(p.logs))} step failed (exit code ${st?.exitCode ?? '?'})`);
      const phase = phaseOf(p.logs);
      if (phase === 'build') this.set(p, 'building');
      if (phase === 'start') this.set(p, 'starting');
      if (phase === 'start' && st.ip && (await this.probe(st.ip, port))) {
        p.target = { host: st.ip, port }; p.readyAt = this.now(); p.lastAccessAt = this.now();
        this.set(p, 'ready');
        return;
      }
      if (this.now() > deadline) return this.fail(p, `the app did not start within ${Math.round(this.cfg.buildTimeoutMs / 60_000)} minutes`);
    }
  }
}

const phaseLabel = (ph: 'install' | 'build' | 'start' | null) => (ph === 'build' ? 'build' : ph === 'start' ? 'start' : 'install');
