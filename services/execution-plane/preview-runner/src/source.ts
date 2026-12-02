/**
 * Source of a preview: the exact commit of the change set, written to a fresh folder on the runner host.
 *  - integration: the harness's per-work-item bare repository (<workspace root>/<tenant>/_wi/<work item>.git, see
 *    harness-runner internal/service/scm.go) → `git archive <commit>`; no network, no credentials;
 *  - git: a public GitHub repository → shallow fetch of the commit (private repositories need the integration repo).
 * Git runs on the runner host with prompts disabled; the archive is extracted, never executed here.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ProjectFs } from './detect.js';

export type PreviewSource =
  | { kind: 'integration'; tenant: string; workItem: string; commit: string }
  | { kind: 'git'; url: string; commit: string };

const SAFE = /^[A-Za-z0-9._-]{1,200}$/;
const COMMIT = /^[0-9a-f]{7,64}$/;
const GITHUB = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?(\.git)?$/;

/** Same mapping as harness-runner `refPart`: anything outside [A-Za-z0-9._-] becomes `_`, then trim `._`. */
export const refPart = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '');

export function validateSource(s: PreviewSource): string | null {
  if (!COMMIT.test(s.commit)) return 'commit must be a hex sha';
  if (s.kind === 'integration') {
    if (!SAFE.test(s.tenant) || s.tenant.startsWith('.')) return 'invalid tenant';
    if (!s.workItem || s.workItem.length > 200 || !refPart(s.workItem)) return 'invalid work item';
    return null;
  }
  return GITHUB.test(s.url) ? null : 'only https://github.com/<owner>/<repo> sources are supported';
}

export const integrationRepo = (workspaceRoot: string, tenant: string, workItem: string) => path.join(workspaceRoot, tenant, '_wi', `${refPart(workItem)}.git`);

function run(cmd: string, args: string[], opts: { cwd?: string; stdinFrom?: NodeJS.ReadableStream; timeoutMs?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: [opts.stdinFrom ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    p.stdout?.on('data', (d: Buffer) => { if (out.length < 100_000) out += d.toString(); });
    p.stderr?.on('data', (d: Buffer) => { if (err.length < 20_000) err += d.toString(); });
    if (opts.stdinFrom && p.stdin) opts.stdinFrom.pipe(p.stdin);
    const t = setTimeout(() => p.kill('SIGKILL'), opts.timeoutMs ?? 5 * 60_000);
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => { clearTimeout(t); code === 0 ? resolve(out) : reject(new Error(`${cmd} ${args[0] ?? ''} failed (${code}): ${err.trim().slice(0, 500)}`)); });
  });
}

/** Writes the commit's tree into `dest` (created empty). */
export async function materialize(s: PreviewSource, dest: string, workspaceRoot: string): Promise<void> {
  const bad = validateSource(s);
  if (bad) throw new Error(bad);
  fs.mkdirSync(dest, { recursive: true });
  if (s.kind === 'integration') {
    const repo = integrationRepo(workspaceRoot, s.tenant, s.workItem);
    if (!fs.existsSync(path.join(repo, 'HEAD'))) throw new Error('the work item has no integration repository on this runner (was it built by an agent here?)');
    const archive = spawn('git', ['-c', 'safe.directory=*', '--git-dir', repo, 'archive', '--format=tar', s.commit], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    archive.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    const archived = new Promise<void>((res, rej) => archive.on('close', (c) => (c === 0 ? res() : rej(new Error(`git archive ${s.commit}: ${err.trim().slice(0, 300) || `exit ${c}`}`)))));
    await Promise.all([run('tar', ['-x', '--no-same-owner', '-C', dest], { stdinFrom: archive.stdout }), archived]);
    return;
  }
  await run('git', ['init', '-q', dest]);
  await run('git', ['-C', dest, 'fetch', '-q', '--depth', '1', s.url, s.commit], { timeoutMs: 10 * 60_000 });
  await run('git', ['-C', dest, '-c', 'advice.detachedHead=false', 'checkout', '-q', 'FETCH_HEAD']);
  fs.rmSync(path.join(dest, '.git'), { recursive: true, force: true });
}

/** Read-only view of a source folder for detection (paths stay inside `root`; symlinks are not followed out). */
export function folderFs(root: string): ProjectFs {
  const inside = (p: string) => { const f = path.resolve(root, p); return f === root || f.startsWith(root + path.sep) ? f : null; };
  return {
    read(p) {
      const f = inside(p);
      try { if (!f || fs.lstatSync(f).isSymbolicLink()) return null; return fs.statSync(f).size > 1_000_000 ? null : fs.readFileSync(f, 'utf8'); } catch { return null; }
    },
    exists(p) { const f = inside(p); return !!f && fs.existsSync(f); },
    dirs(p) {
      const f = inside(p);
      try { return f ? fs.readdirSync(f, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules').map((d) => d.name) : []; } catch { return []; }
    },
  };
}
