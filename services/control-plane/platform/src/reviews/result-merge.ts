/**
 * SDLC stage 5/7 "human approval before merge" + CI evidence (docs/modules/reviews.md "Merge gate"): Tool Gateway calls
 * on THE result pull request of a work item, as `system:platform` (GitHub credentials stay in the gateway):
 *  - `pr.reviews`      (github.pr_reviews)  — PR state + human approvals on the current head / changes requested;
 *  - `pr.checks`       (github.pr_checks)   — CI of the head: check runs + commit statuses (passed|failed|pending|none);
 *  - `pr.merge_result` (github.pr_merge)    — merge (squash by default), refused by the gateway unless approvals + CI hold.
 * Never throws: an unreachable gateway / GitHub error comes back as `error` (reviews, CI) or `{ ok: false }` (merge).
 */
import type { CheckState, CiStatus } from '../evidence/pr-evidence.js';
import type { PullRequestSource } from './clients.js';

export interface PrRef { repo: string; number: number; url: string }
type Scope = { tenantId: string; projectId?: string };
const sys = (s: Scope) => ({ tenantId: s.tenantId, ...(s.projectId ? { projectId: s.projectId } : {}), principal: 'system:platform' });
const strs = (v: unknown) => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);
const failure = (code: string | undefined, msg: string | undefined) => `${code || 'error'}: ${msg ?? 'no result returned'}`;

export interface PrReviewRead { state: string; headSha: string; approvals: string[]; staleApprovals: string[]; changesRequested: string[]; mergeCommitSha: string; mergedAt: string; error?: string }
export async function readPrReviews(prs: PullRequestSource, scope: Scope, pr: PrRef, workItemId: string): Promise<PrReviewRead> {
  const empty = { state: '', headSha: '', approvals: [], staleApprovals: [], changesRequested: [], mergeCommitSha: '', mergedAt: '' };
  try {
    const r = await prs.invoke(sys(scope), 'pr.reviews', { repo: pr.repo, number: pr.number }, { taskId: `wi:${workItemId}` });
    const it = r.items[0];
    if (!r.ok || !it) return { ...empty, error: failure(r.errorCode, r.errorMessage) };
    return {
      state: String(it.state ?? ''), headSha: String(it.head_sha ?? ''), approvals: strs(it.approvals), staleApprovals: strs(it.stale_approvals), changesRequested: strs(it.changes_requested),
      mergeCommitSha: String(it.merge_commit_sha ?? ''), mergedAt: String(it.merged_at ?? ''),
    };
  } catch (e) { return { ...empty, error: `tool gateway unreachable: ${(e as Error).message}` }; }
}

const CI_STATUSES: readonly CiStatus[] = ['passed', 'failed', 'pending', 'none'];
const CHECK_STATES: readonly CheckState[] = ['passed', 'failed', 'pending', 'skipped'];
export interface CiRead { headSha: string; status: CiStatus; checks: { name: string; state: CheckState; url?: string }[]; error?: string }
export async function readPrChecks(prs: PullRequestSource, scope: Scope, pr: PrRef, workItemId: string): Promise<CiRead> {
  try {
    const r = await prs.invoke(sys(scope), 'pr.checks', { repo: pr.repo, number: pr.number }, { taskId: `wi:${workItemId}` });
    const it = r.items[0];
    if (!r.ok || !it) return { headSha: '', status: 'none', checks: [], error: failure(r.errorCode, r.errorMessage) };
    const status = CI_STATUSES.includes(it.status as CiStatus) ? (it.status as CiStatus) : 'pending';
    const checks = (Array.isArray(it.checks) ? (it.checks as Record<string, unknown>[]) : []).map((c) => ({
      name: String(c.name ?? ''), state: CHECK_STATES.includes(c.state as CheckState) ? (c.state as CheckState) : 'pending', ...(typeof c.url === 'string' && c.url ? { url: c.url } : {}),
    }));
    return { headSha: String(it.head_sha ?? ''), status, checks };
  } catch (e) { return { headSha: '', status: 'none', checks: [], error: `tool gateway unreachable: ${(e as Error).message}` }; }
}

export type MergeCall = { ok: true; alreadyMerged: boolean; sha: string; mergedAt: string; method: string } | { ok: false; code: string; reason: string };
export async function mergePr(prs: PullRequestSource, scope: Scope, pr: PrRef, workItemId: string, o: { sha?: string; method: string; minApprovals: number }): Promise<MergeCall> {
  try {
    const r = await prs.invoke(sys(scope), 'pr.merge_result', {
      repo: pr.repo, number: pr.number, ...(o.sha ? { sha: o.sha } : {}), merge_method: o.method, min_approvals: o.minApprovals,
    }, { taskId: `wi:${workItemId}` });
    const it = r.items[0];
    if (!r.ok || !it || it.merged !== true) return { ok: false, code: r.errorCode ?? 'UPSTREAM_BROKEN', reason: failure(r.errorCode, r.errorMessage) };
    return { ok: true, alreadyMerged: it.already_merged === true, sha: String(it.sha ?? ''), mergedAt: String(it.merged_at ?? ''), method: String(it.merge_method ?? o.method) };
  } catch (e) { return { ok: false, code: 'UNAVAILABLE', reason: `tool gateway unreachable: ${(e as Error).message}` }; }
}
