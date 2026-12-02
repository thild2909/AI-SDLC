/** Shared by the Result section and the patch download route. */

/** The change set that carries the whole work item result (published by the orchestrator / harness: sourceRef `wi:<id>`). */
export const isWorkItemResult = (c: { sourceRef: string; taskId: string | null }, workItemId: string) =>
  !c.taskId && (c.sourceRef === `wi:${workItemId}` || c.sourceRef === `work_item:${workItemId}`);

/**
 * The pull request of the work item result (SDLC stage 5): the platform records the PR URL it opened for the pushed
 * result branch (`msn/wi-<id>`) on the result change set. GitHub URLs end in `/pull/<number>`.
 */
export const pullRequestOf = (url: string | null | undefined): { number: number; url: string } | null => {
  const m = url ? /^https?:\/\/[^\s]+\/pull\/(\d+)\/?$/.exec(url) : null;
  return m && url ? { number: Number(m[1]), url } : null;
};

export const patchHref = (workItemId: string, changeSetId?: string) =>
  `/work/${encodeURIComponent(workItemId)}/result${changeSetId ? `?changeSet=${encodeURIComponent(changeSetId)}` : ''}`;

/**
 * Human approval before merge + CI evidence of the result pull request (SDLC stage 5/7) — the `pullRequest` part of
 * the QA report (platform evidence/qa-report.ts): approvals on the PR head, CI of the head, merge commit.
 */
export interface PrGate {
  applicable: boolean; reason?: string; state?: string; number?: number; url?: string; headSha?: string; fetchedAt?: string;
  approvals: { status: string; required: number; count: number; approvers: string[]; staleApprovers: string[]; changesRequestedBy: string[] };
  ci: { status: string; headSha?: string; checks: { name: string; state: string; url?: string }[]; error?: string };
  merged?: { sha: string; at: string; method: string };
}
export type GateTone = 'ok' | 'warn' | 'bad' | 'muted';
export interface GateLine { label: string; text: string; tone: GateTone }

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const names = (checks: PrGate['ci']['checks'], state: string) => checks.filter((c) => c.state === state).map((c) => c.name).slice(0, 4).join(', ');

/** Three lines for the Result section: approvals, CI, merge. Empty when the work item has no result pull request. */
export function prGateLines(pr: PrGate | null | undefined): GateLine[] {
  if (!pr?.applicable) return [];
  const a = pr.approvals;
  const who = a.approvers.length ? ` (${a.approvers.join(', ')})` : '';
  const approvals: GateLine = { label: 'Approvals', ...(
    a.status === 'satisfied' ? { text: `${a.count} of ${a.required} required${who}`, tone: 'ok' as const }
    : a.status === 'missing' ? { text: `${a.count} of ${a.required} required${who}, waiting for ${a.required - a.count} more on the current head${a.staleApprovers.length ? `; ${a.staleApprovers.join(', ')} approved an older head` : ''}`, tone: 'warn' as const }
    : a.status === 'changes_requested' ? { text: `changes requested by ${a.changesRequestedBy.join(', ')}`, tone: 'bad' as const }
    : a.status === 'unavailable' ? { text: 'review status could not be read from GitHub', tone: 'warn' as const }
    : a.status === 'not_required' ? { text: `none required at this tier${a.count ? `, ${a.count} given${who}` : ''}`, tone: 'muted' as const }
    : { text: 'not applicable', tone: 'muted' as const }) };
  const c = pr.ci;
  const ci: GateLine = { label: 'CI', ...(
    c.status === 'passed' ? { text: `passed (${plural(c.checks.length, 'check')})`, tone: 'ok' as const }
    : c.status === 'failed' ? { text: `failed: ${names(c.checks, 'failed')}`, tone: 'bad' as const }
    : c.status === 'pending' ? { text: `running: ${names(c.checks, 'pending')}`, tone: 'warn' as const }
    : c.status === 'not_configured' ? { text: 'no CI configured for the repository', tone: 'muted' as const }
    : c.status === 'unavailable' ? { text: `status could not be read${c.error ? ` (${c.error})` : ''}`, tone: 'warn' as const }
    : { text: 'not applicable', tone: 'muted' as const }) };
  const merge: GateLine = { label: 'Merge', ...(
    pr.merged ? { text: `merged (${pr.merged.method || 'squash'}) as ${pr.merged.sha.slice(0, 12)}`, tone: 'ok' as const }
    : pr.state === 'merged' ? { text: 'merged', tone: 'ok' as const }
    : pr.state === 'closed' ? { text: 'closed without merging', tone: 'bad' as const }
    : { text: 'not merged yet: merged after the release approval once approvals and CI pass', tone: 'muted' as const }) };
  return [approvals, ci, merge];
}
