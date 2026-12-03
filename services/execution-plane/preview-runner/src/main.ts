/** Preview runner entry point: internal API (MSN_PREVIEW_API_PORT) + public proxy (MSN_PREVIEW_PROXY_PORT). */
import fs from 'node:fs';
import { createApiServer } from './api.js';
import { DockerClient } from './docker.js';
import { PreviewManager } from './manager.js';
import { createProxyServer } from './proxy.js';
import { folderFs, materialize } from './source.js';

const env = (k: string, d?: string) => { const v = process.env[k]?.trim(); if (v) return v; if (d !== undefined) return d; throw new Error(`${k} is required`); };
const num = (k: string, d: number) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d; };
const log = (msg: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...data }));

const cfg = {
  root: env('MSN_PREVIEW_ROOT'), workspaceRoot: env('MSN_PREVIEW_WORKSPACE_ROOT'), image: env('MSN_PREVIEW_IMAGE'), network: env('MSN_PREVIEW_NETWORK'),
  proxyUrl: process.env.MSN_PREVIEW_EGRESS_PROXY_URL?.trim() || null, uid: num('MSN_PREVIEW_UID', 10001),
  memoryMb: num('MSN_PREVIEW_MEMORY_MB', 2048), cpus: num('MSN_PREVIEW_CPUS', 1.5), pids: num('MSN_PREVIEW_PIDS', 1024),
  maxActive: num('MSN_PREVIEW_MAX_ACTIVE', 3), idleMs: num('MSN_PREVIEW_IDLE_MIN', 30) * 60_000, maxLifeMs: num('MSN_PREVIEW_MAX_LIFE_MIN', 240) * 60_000,
  buildTimeoutMs: num('MSN_PREVIEW_BUILD_TIMEOUT_MIN', 20) * 60_000, pollMs: 2000, maxDiskMb: num('MSN_PREVIEW_MAX_DISK_MB', 4096),
};
fs.mkdirSync(cfg.root, { recursive: true });
const docker = new DockerClient(env('MSN_PREVIEW_DOCKER_SOCKET', '/var/run/docker.sock'));
const manager = new PreviewManager(cfg, { docker, materialize: (s, dest) => materialize(s, dest, cfg.workspaceRoot), folderFs, log });

const apiToken = env('MSN_PREVIEW_API_TOKEN');
const secret = env('MSN_PREVIEW_ACCESS_SECRET');
if (secret.length < 32 || apiToken.length < 24) throw new Error('MSN_PREVIEW_ACCESS_SECRET (>= 32 chars) and MSN_PREVIEW_API_TOKEN (>= 24 chars) must be strong secrets');

void manager.cleanupOrphans().then((n) => n && log('removed leftover preview containers', { count: n })).catch((e: unknown) => log('orphan cleanup failed', { err: (e as Error).message }));
const sweeper = setInterval(() => { void manager.sweep().catch((e: unknown) => log('sweep failed', { err: (e as Error).message })); }, 30_000);

const api = createApiServer(manager, apiToken).listen(num('MSN_PREVIEW_API_PORT', 8471), () => log('preview api listening'));
// MSN_PREVIEW_DOMAIN: the wildcard domain of subdomain addresses (optional; path addresses /project/<slug>/ always work)
const proxy = createProxyServer({ domain: env('MSN_PREVIEW_DOMAIN', 'preview.invalid'), consoleOrigin: env('MSN_PREVIEW_CONSOLE_ORIGIN'), secret,
  get: (id) => manager.get(id), bySlug: (slug) => manager.bySlugOf(slug), touch: (id) => manager.touch(id) })
  .listen(num('MSN_PREVIEW_PROXY_PORT', 8472), () => log('preview proxy listening'));

const shutdown = () => { clearInterval(sweeper); api.close(); proxy.close(); setTimeout(() => process.exit(0), 2000).unref(); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
