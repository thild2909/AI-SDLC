/**
 * SDLC stage 5 "Development → Pull Request" (docs/modules/reviews.md "Result pull request"): once the harness pushed a
 * work item's integrated result to `msn/wi-<id>` (MSN_HARNESS_RESULT_PUSH), the orchestrator asks the platform
 * (WorkService.OpenResultPullRequest) to open THE pull request of that branch. The platform calls the Tool Gateway
 * capability `pr.publish_result` as `system:platform` — GitHub credentials stay in the gateway — and records the PR on
 * the work item: its URL on the result change set (`harness` / `wi:<id>`) and a `work_item.pull_request_opened` event.
 *
 * Best effort and never blocking: no gateway client, a non-GitHub remote, policy approval required or GitHub not
 * configured ⇒ `opened: false` + `skippedReason`. Idempotent: the gateway reuses the open PR of the branch.
 */
import type { RiskTier } from '../common/contracts.js';
import type { PullRequestSource } from './clients.js';

export interface ResultPullRequestInput {
  workItemId: string; remote: string; branch: string; baseBranch?: string; headCommit?: string; title?: string; body?: string;
}
export interface ResultPullRequestDto {
  opened: boolean; number: number; url: string; state: string; repo: string; created: boolean; skippedReason: string;
}

const skipped = (reason: string, repo = ''): ResultPullRequestDto => ({ opened: false, number: 0, url: '', state: '', repo, created: false, skippedReason: reason });

/**
 * `owner/name` of a GitHub remote (https://github.com/o/r(.git), ssh://git@github.com/o/r.git, git@github.com:o/r.git);
 * undefined for any other host / a local path. GitHub Enterprise hosts are recognised by their `github.` prefix.
 */
export function githubRepoOf(remote: string): string | undefined {
  const r = remote.trim();
  let host = ''; let path = '';
  const scp = /^[A-Za-z0-9_.-]+@([^:/]+):(.+)$/.exec(r);
  if (scp) { host = scp[1]!; path = scp[2]!; } else {
    try { const u = new URL(r); if (!['https:', 'http:', 'ssh:', 'git:'].includes(u.protocol)) return undefined; host = u.hostname; path = u.pathname; } catch { return undefined; }
  }
  const h = host.toLowerCase();
  if (h !== 'github.com' && !h.endsWith('.github.com') && !h.startsWith('github.')) return undefined; // github.com / GHE (github.<corp>)
  const m = /^\/?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(\.git)?\/?$/.exec(path);
  return m ? `${m[1]}/${m[2]}` : undefined;
}

/** Gateway error codes that mean "not possible here" rather than "broken": recorded as skipped. */
const SKIP_CODES: ReadonlySet<string> = new Set(['APPROVAL_REQUIRED', 'POLICY_DENY', 'NOT_FOUND', 'PERMISSION_DENIED', 'UNAVAILABLE', 'BAD_INPUT']);

export async function openResultPullRequest(
  prs: PullRequestSource | undefined, scope: { tenantId: string; projectId?: string }, input: ResultPullRequestInput,
): Promise<ResultPullRequestDto> {
  if (!input.branch) return skipped('no result branch was pushed');
  if (!prs) return skipped('tool gateway client not configured');
  const repo = githubRepoOf(input.remote);
  if (!repo) return skipped('the remote is not a GitHub repository');
  const title = (input.title?.trim() || `Work item ${input.workItemId}`).slice(0, 256);
  const body = (input.body ?? `Integrated result of work item ${input.workItemId}${input.headCommit ? ` (commit ${input.headCommit.slice(0, 12)})` : ''}, published by MSN.`).slice(0, 60_000);
  let r;
  try {
    r = await prs.invoke({ tenantId: scope.tenantId, ...(scope.projectId ? { projectId: scope.projectId } : {}), principal: 'system:platform' }, 'pr.publish_result',
      { repo, head: input.branch, ...(input.baseBranch ? { base: input.baseBranch } : {}), title, body }, { taskId: `wi:${input.workItemId}` });
  } catch (e) {
    return skipped(`tool gateway unreachable: ${(e as Error).message}`, repo);
  }
  if (!r.ok || !r.items[0]) {
    const code = r.errorCode ?? '';
    const why = `${code || 'error'}: ${r.errorMessage ?? 'no pull request returned'}`;
    return skipped(SKIP_CODES.has(code) ? `pull request not opened (${why})` : `pull request failed (${why})`, repo);
  }
  const it = r.items[0];
  const number = Number(it.number ?? 0);
  const url = typeof it.url === 'string' ? it.url : '';
  if (!number || !url) return skipped('the gateway returned no pull request number/url', repo);
  return { opened: true, number, url, state: String(it.state ?? 'open'), repo, created: it.created === true, skippedReason: '' };
}

/** `owner/repo` + number of a pull request URL (`https://<github host>/<owner>/<repo>/pull/<n>`); undefined otherwise. */
export function pullRequestRefOf(url: string | null | undefined): { repo: string; number: number; url: string } | undefined {
  const m = url ? /^https?:\/\/[^/\s]+\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/.exec(url.trim()) : null;
  return m ? { repo: `${m[1]}/${m[2]}`, number: Number(m[3]), url: url!.trim() } : undefined;
}

/** Merge request of the lifecycle merge gate (WorkService.MergeResultPullRequest, wil-merge-result). */
export interface MergeResultInput { workItemId: string; repo?: string; number?: number; headCommit?: string; mergeMethod?: string; tier?: RiskTier }
export interface MergeResultDto {
  merged: boolean; alreadyMerged: boolean; sha: string; mergedAt: string; mergeMethod: string;
  skipped: boolean; reason: string; conflict: boolean; number: number; url: string; repo: string;
}
export const mergeSkipped = (reason: string, pr?: { repo?: string; number?: number; url?: string }): MergeResultDto =>
  ({ merged: false, alreadyMerged: false, sha: '', mergedAt: '', mergeMethod: '', skipped: true, reason, conflict: false, number: pr?.number ?? 0, url: pr?.url ?? '', repo: pr?.repo ?? '' });

/** Live preview of the work item result (WorkService.PrepareResultPreview, lifecycle wil-preview-gate). */
export interface ResultPreviewInput { workItemId: string; headCommit: string; start: boolean }
export interface ResultPreviewDto {
  configured: boolean; canRun: boolean; reason: string; pending: boolean; changeSetId: string; commit: string;
  previewId: string; status: string; framework: string; error: string; logs: string; url: string;
}
export const previewUnavailable = (reason: string, more: Partial<ResultPreviewDto> = {}): ResultPreviewDto =>
  ({ configured: false, canRun: false, reason, pending: false, changeSetId: '', commit: '', previewId: '', status: '', framework: '', error: '', logs: '', url: '', ...more });
type PreviewFn = (tenantId: string, input: ResultPreviewInput) => Promise<ResultPreviewDto>;
type OpenFn = (tenantId: string, input: ResultPullRequestInput) => Promise<ResultPullRequestDto>;
type RefreshFn = (tenantId: string, workItemId: string) => Promise<unknown>;
type MergeFn = (tenantId: string, input: MergeResultInput) => Promise<MergeResultDto>;
/**
 * Process-wide late binding (like reviews/readiness.ts): ReviewsHooks binds ReviewService.openResultPullRequest /
 * refreshResultPullRequest / mergeResultPullRequest on module init; the gRPC WorkService handlers (and EvaluateGates
 * for GQ) call them. Unbound (reviews module absent) ⇒ skipped.
 */
export class ResultPullRequests {
  private fn: OpenFn | undefined;
  private refreshFn: RefreshFn | undefined;
  private mergeFn: MergeFn | undefined;
  private previewFn: PreviewFn | undefined;
  bind(fn: OpenFn | undefined, more: { refresh?: RefreshFn; merge?: MergeFn; preview?: PreviewFn } = {}) {
    this.fn = fn; this.refreshFn = fn ? more.refresh : undefined; this.mergeFn = fn ? more.merge : undefined; this.previewFn = fn ? more.preview : undefined;
  }
  async preview(tenantId: string, input: ResultPreviewInput): Promise<ResultPreviewDto> {
    return this.previewFn ? this.previewFn(tenantId, input) : previewUnavailable('reviews module not wired (live preview unavailable)');
  }
  async open(tenantId: string, input: ResultPullRequestInput): Promise<ResultPullRequestDto> {
    return this.fn ? this.fn(tenantId, input) : skipped('reviews module not wired (result pull requests unavailable)');
  }
  /** Re-reads the result PR's reviews + CI into work-item evidence (GQ). No-op when unbound. Never throws. */
  async refresh(tenantId: string, workItemId: string): Promise<void> {
    if (!this.refreshFn) return;
    try { await this.refreshFn(tenantId, workItemId); } catch { /* best effort: GQ reads the evidence it has (stale reads show fetchedAt) */ }
  }
  async merge(tenantId: string, input: MergeResultInput): Promise<MergeResultDto> {
    return this.mergeFn ? this.mergeFn(tenantId, input) : mergeSkipped('reviews module not wired (result pull requests unavailable)');
  }
}
export const resultPullRequests = new ResultPullRequests();
