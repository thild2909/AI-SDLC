/**
 * GitHub REST transports. Both authenticate as the GitHub App installation (same identity ⇒ same security posture,
 * so the CLI is a legitimate fallback):
 *  - AppHttpTransport: fetch + installation token.
 *  - GhCliTransport: `gh api` with GH_TOKEN = installation token (fallback when the HTTP path is broken, e.g. proxy).
 */
import { spawn } from 'node:child_process';
import { GatewayError } from '../../core/errors.js';
import { statusToCode, type HttpClient } from '../http.js';
import type { GitHubAppAuth } from './app-auth.js';

export interface GitHubCall { method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'; path: string; body?: unknown; query?: Record<string, string | number | undefined>; accept?: string }

export interface GitHubTransport {
  readonly kind: 'http' | 'cli';
  /** `repo` selects the installation; `path` is relative to the API base (e.g. /repos/o/r/pulls). */
  call<T = unknown>(repo: string, c: GitHubCall, signal?: AbortSignal): Promise<T>;
}

const qs = (q?: Record<string, string | number | undefined>) => {
  if (!q) return '';
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

/** GitHub-specific error semantics on top of the generic status mapping. */
export function githubError(status: number, body: string, where: string): GatewayError {
  const msg = (() => { try { return String((JSON.parse(body) as { message?: string }).message ?? body); } catch { return body; } })().slice(0, 300);
  if ((status === 403 || status === 429) && /rate limit/i.test(msg)) return new GatewayError('RATE_LIMITED', `${where}: ${msg}`);
  if (status === 403 && /not accessible by integration|must have (admin|push) access|permission/i.test(msg)) return new GatewayError('PERMISSION_DENIED', `${where}: ${msg}`);
  if (status === 422 && /already exists/i.test(msg)) return new GatewayError('CONFLICT', `${where}: ${msg}`);
  if (status === 422 && /not a fast forward|update is not a fast-forward/i.test(msg)) return new GatewayError('CONFLICT', `${where}: ${msg}`);
  // pulls.merge: 405 "Pull Request is not mergeable" (conflict / branch protection), 409 "Head branch was modified"
  if (status === 405 || status === 409) return new GatewayError('CONFLICT', `${where}: ${msg}`);
  return new GatewayError(statusToCode(status, { apiSemantics: true }), `${where} → HTTP ${status}: ${msg}`);
}

export class AppHttpTransport implements GitHubTransport {
  readonly kind = 'http' as const;
  constructor(private readonly auth: GitHubAppAuth, private readonly http: HttpClient) {}
  async call<T>(repo: string, c: GitHubCall, signal?: AbortSignal): Promise<T> {
    const token = await this.auth.installationToken(repo, signal);
    const url = `${this.auth.apiBase}${c.path}${qs(c.query)}`;
    return this.http.json<T>(url, {
      method: c.method,
      headers: { authorization: `token ${token}`, accept: c.accept ?? 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      ...(c.body !== undefined ? { body: c.body } : {}),
      ...(signal ? { signal } : {}),
    }, (res, text) => githubError(res.status, text, `${c.method} ${c.path}`));
  }
}

export interface ProcResult { code: number; stdout: string; stderr: string }
export type ProcRunner = (cmd: string, args: string[], opts: { env: Record<string, string>; input?: string; signal?: AbortSignal }) => Promise<ProcResult>;

export const spawnRunner: ProcRunner = (cmd, args, opts) => new Promise((resolve, reject) => {
  const child = spawn(cmd, args, { env: { ...process.env, ...opts.env }, stdio: ['pipe', 'pipe', 'pipe'], ...(opts.signal ? { signal: opts.signal } : {}), windowsHide: true });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d: Buffer) => { stdout += d.toString('utf8'); });
  child.stderr.on('data', (d: Buffer) => { stderr += d.toString('utf8'); });
  child.on('error', reject);
  child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  if (opts.input !== undefined) child.stdin.end(opts.input); else child.stdin.end();
});

export class GhCliTransport implements GitHubTransport {
  readonly kind = 'cli' as const;
  constructor(private readonly auth: GitHubAppAuth, private readonly run: ProcRunner = spawnRunner, private readonly ghPath = 'gh') {}

  async call<T>(repo: string, c: GitHubCall, signal?: AbortSignal): Promise<T> {
    const token = await this.auth.installationToken(repo, signal);
    const args = ['api', `${c.path.replace(/^\//, '')}${qs(c.query)}`, '--method', c.method, '-H', `Accept: ${c.accept ?? 'application/vnd.github+json'}`, '-i'];
    if (c.body !== undefined) args.push('--input', '-');
    const host = new URL(this.auth.apiBase).host;
    const env: Record<string, string> = { GH_TOKEN: token, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' };
    if (host !== 'api.github.com') env['GH_HOST'] = host.replace(/^api\./, '');
    let r: ProcResult;
    try {
      r = await this.run(this.ghPath, args, { env, ...(c.body !== undefined ? { input: JSON.stringify(c.body) } : {}), ...(signal ? { signal } : {}) });
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.name === 'AbortError') throw new GatewayError('TIMEOUT', 'gh cli aborted');
      if (err.code === 'ENOENT') throw new GatewayError('UPSTREAM_BROKEN', 'gh cli not installed');
      throw new GatewayError('UPSTREAM_TRANSIENT', `gh cli failed to start: ${err.message}`);
    }
    // `-i` prints the HTTP status line + headers, a blank line, then the body.
    const out = r.stdout.replace(/\r\n/g, '\n');
    const m = /^HTTP\/[\d.]+ (\d{3})[^\n]*\n((?:[^\n]+\n)*)\n([\s\S]*)$/.exec(out);
    const status = m ? Number(m[1]) : r.code === 0 ? 200 : 0;
    const body = m ? m[3] ?? '' : out;
    if (status === 0) throw new GatewayError('UPSTREAM_BROKEN', `gh cli error: ${(r.stderr || out).slice(0, 300)}`);
    if (status >= 400) throw githubError(status, body || r.stderr, `gh ${c.method} ${c.path}`);
    if (!body.trim()) return null as T;
    try { return JSON.parse(body) as T; } catch { throw new GatewayError('UPSTREAM_BROKEN', 'gh cli returned invalid JSON'); }
  }
}
