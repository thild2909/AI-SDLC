/**
 * Result pull request evidence (SDLC stage 5/7 "human approval before merge" + CI evidence), bound to the WORK ITEM as
 * `supporting` (never proving: it must not make the work item's G1/G6 results stale) and read by GQ (qa-report.ts):
 *  - `pr_review`    — who approved the PR's current head / requests changes (GitHub reviews + human approvals of the
 *                     result change set), authority human_review;
 *  - `ci_checks`    — CI of the PR head (GitHub check runs + commit statuses): passed | failed | pending | none;
 *  - `result_merge` — the merge commit of the result PR (lifecycle merge gate, wil-merge-result).
 * Lineage = (work item, method, PR): params stay constant, the observed facts live in `links` (`key:v1:v2`, each value
 * URI-encoded) together with `fetched_at`, so every CHANGED observation is a new version of the same lineage. Pure.
 */
import type { EvidenceInputLike } from '../common/contracts.js';
import type { StoredEvidence } from './core.js';

export const PR_REVIEW_METHOD = 'pr_review';
export const CI_CHECKS_METHOD = 'ci_checks';
export const RESULT_MERGE_METHOD = 'result_merge';
export const RESULT_PR_METHODS: readonly string[] = [PR_REVIEW_METHOD, CI_CHECKS_METHOD, RESULT_MERGE_METHOD];

export type CiStatus = 'passed' | 'failed' | 'pending' | 'none';
export type CheckState = 'passed' | 'failed' | 'pending' | 'skipped';
export interface PrRef { repo: string; number: number; url: string }
export interface PrReviewFacts extends PrRef {
  state: string; headSha: string; approvals: string[]; staleApprovals: string[]; changesRequested: string[]; requiredApprovals: number; error?: string;
}
export interface CiFacts extends PrRef { headSha: string; status: CiStatus; checks: { name: string; state: CheckState; url?: string }[]; error?: string }
export interface MergeFacts extends PrRef { sha: string; at: string; method: string; alreadyMerged: boolean }
export type Observed<T> = T & { evidenceId: string; result: string; fetchedAt: string };

const link = (key: string, ...values: (string | number)[]) => [key, ...values.map((v) => encodeURIComponent(String(v)))].join(':');
const parse = (links: readonly string[]) => links.map((l) => { const [k, ...v] = l.split(':'); return { k: k ?? '', v: v.map((x) => { try { return decodeURIComponent(x); } catch { return x; } }) }; });
const first = (ls: ReturnType<typeof parse>, k: string) => ls.find((l) => l.k === k)?.v ?? [];
const all = (ls: ReturnType<typeof parse>, k: string) => ls.filter((l) => l.k === k).map((l) => l.v);

/** The observed facts without the fetch time: equal ⇒ nothing changed, no new evidence version. */
export const factsDigest = (links: readonly string[]) => links.filter((l) => !l.startsWith('fetched_at:')).slice().sort().join('\n');

interface Base { tenantId: string; projectId: string; workItemId: string; fetchedAt: string }
const baseInput = (b: Base, pr: PrRef, method: string) => ({
  tenantId: b.tenantId, projectId: b.projectId, subject: { kind: 'work_item', id: b.workItemId }, operation: `reviews.result_pr.${method}`, method,
  params: { check_scope: 'work_item', work_item_id: b.workItemId, pull_request: `${pr.repo}#${pr.number}` }, confidence: 'observed' as const,
  producer: { principal: 'system:platform' },
});

export function prReviewEvidence(b: Base, f: PrReviewFacts): EvidenceInputLike {
  const result = f.error ? 'not_run' : f.changesRequested.length ? 'failed' : f.approvals.length >= f.requiredApprovals ? 'passed' : 'blocked';
  return {
    ...baseInput(b, f, PR_REVIEW_METHOD), result, authority: 'human_review', environment: { ...(f.headSha ? { commit: f.headSha } : {}), runner: 'msn-platform:reviews' },
    links: [link('pull_request', f.url), link('state', f.state), link('head', f.headSha), link('required_approvals', f.requiredApprovals),
      ...f.approvals.map((a) => link('approver', a)), ...f.staleApprovals.map((a) => link('stale_approval', a)), ...f.changesRequested.map((a) => link('changes_requested', a)),
      ...(f.error ? [link('error', f.error.slice(0, 300))] : []), link('fetched_at', b.fetchedAt)],
    summary: f.error ? `PR #${f.number} reviews unavailable: ${f.error}`.slice(0, 2000)
      : `PR #${f.number} (${f.state}): ${f.approvals.length}/${f.requiredApprovals} human approval(s) on ${f.headSha.slice(0, 12)}${f.changesRequested.length ? `, changes requested by ${f.changesRequested.join(', ')}` : ''}`,
  };
}

export function ciEvidence(b: Base, f: CiFacts): EvidenceInputLike {
  const result = f.error ? 'not_run' : f.status === 'passed' ? 'passed' : f.status === 'failed' ? 'failed' : f.status === 'pending' ? 'blocked' : 'skipped';
  return {
    ...baseInput(b, f, CI_CHECKS_METHOD), result, authority: 'ci', environment: { ...(f.headSha ? { commit: f.headSha } : {}), runner: 'github:checks' },
    coverage: { status: f.error ? 'unknown' : 'complete', examined: f.checks.length, total: f.checks.length },
    links: [link('pull_request', f.url), link('head', f.headSha), link('ci', f.status), ...f.checks.slice(0, 200).map((c) => link('check', c.state, c.name, c.url ?? '')),
      ...(f.error ? [link('error', f.error.slice(0, 300))] : []), link('fetched_at', b.fetchedAt)],
    summary: f.error ? `CI of PR #${f.number} unavailable: ${f.error}`.slice(0, 2000)
      : `CI ${f.status} on ${f.headSha.slice(0, 12)}: ${f.checks.filter((c) => c.state === 'passed').length}/${f.checks.length} check(s) passed`,
  };
}

export function mergeEvidence(b: Base, f: MergeFacts): EvidenceInputLike {
  return {
    ...baseInput(b, f, RESULT_MERGE_METHOD), result: 'passed', authority: 'outside_service', environment: { ...(f.sha ? { commit: f.sha } : {}), runner: 'github:pulls.merge' },
    links: [link('pull_request', f.url), link('merge_commit', f.sha), link('merged_at', f.at), link('merge_method', f.method), ...(f.alreadyMerged ? [link('already_merged', 'true')] : []), link('fetched_at', b.fetchedAt)],
    summary: `PR #${f.number} merged (${f.method}) as ${f.sha.slice(0, 12)} at ${f.at}`,
  };
}

const prRefOf = (e: StoredEvidence, ls: ReturnType<typeof parse>): PrRef => {
  const ref = String(e.params.pull_request ?? '');
  const i = ref.lastIndexOf('#');
  return { repo: i > 0 ? ref.slice(0, i) : '', number: i > 0 ? Number(ref.slice(i + 1)) || 0 : 0, url: first(ls, 'pull_request')[0] ?? '' };
};
const obs = (e: StoredEvidence, ls: ReturnType<typeof parse>) => ({ evidenceId: e.evidenceId, result: e.result, fetchedAt: first(ls, 'fetched_at')[0] ?? e.createdAt });

export function decodePrReview(e: StoredEvidence): Observed<PrReviewFacts> {
  const ls = parse(e.links);
  const err = first(ls, 'error')[0];
  return {
    ...prRefOf(e, ls), ...obs(e, ls), state: first(ls, 'state')[0] ?? '', headSha: first(ls, 'head')[0] ?? '', requiredApprovals: Number(first(ls, 'required_approvals')[0] ?? 0) || 0,
    approvals: all(ls, 'approver').map((v) => v[0] ?? ''), staleApprovals: all(ls, 'stale_approval').map((v) => v[0] ?? ''), changesRequested: all(ls, 'changes_requested').map((v) => v[0] ?? ''),
    ...(err ? { error: err } : {}),
  };
}

export function decodeCi(e: StoredEvidence): Observed<CiFacts> {
  const ls = parse(e.links);
  const err = first(ls, 'error')[0];
  const status = (first(ls, 'ci')[0] ?? 'none') as CiStatus;
  return {
    ...prRefOf(e, ls), ...obs(e, ls), headSha: first(ls, 'head')[0] ?? '', status: ['passed', 'failed', 'pending', 'none'].includes(status) ? status : 'none',
    checks: all(ls, 'check').map(([state, name, url]) => ({ name: name ?? '', state: (state ?? 'pending') as CheckState, ...(url ? { url } : {}) })),
    ...(err ? { error: err } : {}),
  };
}

export function decodeMerge(e: StoredEvidence): Observed<MergeFacts> {
  const ls = parse(e.links);
  return { ...prRefOf(e, ls), ...obs(e, ls), sha: first(ls, 'merge_commit')[0] ?? '', at: first(ls, 'merged_at')[0] ?? '', method: first(ls, 'merge_method')[0] ?? '', alreadyMerged: first(ls, 'already_merged')[0] === 'true' };
}

/** Latest evidence per method (by creation time, then version) among the given ones. */
export function latestByMethod(evidence: readonly StoredEvidence[], method: string): StoredEvidence | undefined {
  return evidence.filter((e) => e.method === method).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.evidenceVersion - b.evidenceVersion).pop();
}

/** What GQ / the console know about the result PR of a work item (undefined = no PR evidence ⇒ not applicable). */
export interface ResultPrEvidence { review?: Observed<PrReviewFacts>; ci?: Observed<CiFacts>; merge?: Observed<MergeFacts> }
export function resultPrEvidence(evidence: readonly StoredEvidence[]): ResultPrEvidence | undefined {
  const r = latestByMethod(evidence, PR_REVIEW_METHOD); const c = latestByMethod(evidence, CI_CHECKS_METHOD); const m = latestByMethod(evidence, RESULT_MERGE_METHOD);
  if (!r && !c && !m) return undefined;
  return { ...(r ? { review: decodePrReview(r) } : {}), ...(c ? { ci: decodeCi(c) } : {}), ...(m ? { merge: decodeMerge(m) } : {}) };
}
