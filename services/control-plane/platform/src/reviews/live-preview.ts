/**
 * Live preview of a change set (console Code & Reviews → Preview): the preview runner
 * (services/execution-plane/preview-runner) builds and runs the change set's head commit in a sandboxed container
 * and serves it on `<preview id>.<MSN_PREVIEW_DOMAIN>`. The platform decides WHAT runs (the source of the commit),
 * WHO may start / stop it (member+) and hands viewers a short-lived signed access link.
 *
 * Sources: harness change sets → the work item's integration repository on the runner host (exact agent result,
 * no credentials); GitHub PR change sets → a shallow fetch of the head commit (public repositories). Pasted diffs
 * have no commit to run.
 */
import { createHmac } from 'node:crypto';
import { PlatformError } from '../common/errors.js';

export type PreviewStatus = 'preparing' | 'installing' | 'building' | 'starting' | 'ready' | 'failed' | 'stopped';
export interface RunnerPreview {
  id: string; changeSetId: string; commit: string; status: PreviewStatus; framework: string | null; error: string | null;
  createdAt: string; updatedAt: string; readyAt: string | null; expiresAt: string | null;
}
export type PreviewSourceDto = { kind: 'integration'; workItem: string; commit: string } | { kind: 'git'; url: string; commit: string };

export interface PreviewRunnerClient {
  start(tenant: string, changeSetId: string, source: PreviewSourceDto): Promise<RunnerPreview>;
  lookup(tenant: string, changeSetId: string, commit: string): Promise<RunnerPreview | null>;
  get(tenant: string, id: string): Promise<RunnerPreview | null>;
  stop(tenant: string, id: string): Promise<RunnerPreview | null>;
  logs(tenant: string, id: string): Promise<string>;
}

export interface LivePreviewConfig { client: PreviewRunnerClient; domain: string; accessSecret: string; accessTtlSec: number }

/** What to run for a change set revision, or why it cannot run. */
export function previewSourceOf(cs: { source: string; sourceRef: string; workItemId: string | null; headCommit: string | null }, revHead: string | null):
  { ok: true; source: PreviewSourceDto } | { ok: false; reason: string } {
  const commit = (revHead ?? cs.headCommit ?? '').trim();
  if (cs.source === 'manual') return { ok: false, reason: 'a pasted diff has no commit to build; import the pull request or run it as an agent task' };
  if (!/^[0-9a-f]{7,64}$/.test(commit)) return { ok: false, reason: 'this change set has no head commit to build yet' };
  if (cs.source === 'harness') {
    if (!cs.workItemId) return { ok: false, reason: 'this agent change set is not linked to a work item' };
    return { ok: true, source: { kind: 'integration', workItem: cs.workItemId, commit } };
  }
  if (cs.source === 'github_pr') {
    const repo = cs.sourceRef.split('#')[0] ?? '';
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return { ok: false, reason: 'unknown pull request repository' };
    return { ok: true, source: { kind: 'git', url: `https://github.com/${repo}.git`, commit } };
  }
  return { ok: false, reason: `change sets from ${cs.source} cannot be previewed` };
}

/** Same token format as preview-runner src/token.ts. */
export function signPreviewAccess(secret: string, previewId: string, expiresAtSec: number): string {
  const body = Buffer.from(JSON.stringify({ p: previewId, e: expiresAtSec })).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}
export function previewAccessUrl(cfg: Pick<LivePreviewConfig, 'domain' | 'accessSecret' | 'accessTtlSec'>, previewId: string, nowSec: number): string {
  return `https://${previewId}.${cfg.domain}/?__msn_access=${signPreviewAccess(cfg.accessSecret, previewId, nowSec + cfg.accessTtlSec)}`;
}

/** HTTP client of the runner's internal API (bearer token; app network). */
export class HttpPreviewRunnerClient implements PreviewRunnerClient {
  constructor(private readonly baseUrl: string, private readonly token: string, private readonly timeoutMs = 15_000) {}
  private async call<T>(method: string, path: string, body?: unknown): Promise<T | null> {
    let r: Response;
    try {
      r = await fetch(`${this.baseUrl.replace(/\/+$/, '')}${path}`, {
        method, headers: { authorization: `Bearer ${this.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) { throw new PlatformError('UPSTREAM_TRANSIENT', `preview runner unreachable: ${(e as Error).message}`); }
    if (r.status === 404) return null;
    const text = await r.text();
    if (!r.ok) {
      let msg = text.slice(0, 300);
      try { msg = (JSON.parse(text) as { error?: string }).error ?? msg; } catch { /* plain text */ }
      throw new PlatformError(r.status === 400 ? 'BAD_INPUT' : 'UPSTREAM_BROKEN', `preview runner: ${msg}`);
    }
    return JSON.parse(text) as T;
  }
  async start(tenant: string, changeSetId: string, source: PreviewSourceDto) {
    const p = await this.call<RunnerPreview>('POST', '/v1/previews', { tenant, changeSetId, source });
    if (!p) throw new PlatformError('UPSTREAM_BROKEN', 'preview runner: no preview returned');
    return p;
  }
  lookup(tenant: string, changeSetId: string, commit: string) {
    return this.call<RunnerPreview>('GET', `/v1/previews/lookup?${new URLSearchParams({ tenant, changeSetId, commit })}`);
  }
  get(tenant: string, id: string) { return this.call<RunnerPreview>('GET', `/v1/previews/${encodeURIComponent(id)}?${new URLSearchParams({ tenant })}`); }
  stop(tenant: string, id: string) { return this.call<RunnerPreview>('POST', `/v1/previews/${encodeURIComponent(id)}/stop?${new URLSearchParams({ tenant })}`); }
  async logs(tenant: string, id: string) { return (await this.call<{ logs: string }>('GET', `/v1/previews/${encodeURIComponent(id)}/logs?${new URLSearchParams({ tenant })}`))?.logs ?? ''; }
}
