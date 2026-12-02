/**
 * "Result" of a work item: what the agents produced, as change sets of the reviews module.
 *  - the work-item change set (source `harness`, sourceRef `wi:<id>`): the merge of every task's result
 *    (refs/heads/wi/<id> of the work item's integration repository), published by the orchestrator once every task
 *    is verified — changed files, link to the review, patch download;
 *  - per-task change sets (task workspace diffs), and an import button for builder tasks whose diff was not imported.
 */
import Link from 'next/link';
import { Download } from 'lucide-react';
import { ErrorPanel, Mono, Notice, Time } from '@/components/ui';
import { settle } from '@/lib/errors';
import type { ServerApi } from '@/lib/server/trpc';
import type { TaskSummary } from '@/lib/trpc/types';
import { ImportDiffButton } from './import-diff-button';
import { isWorkItemResult, patchHref, prGateLines, pullRequestOf, type GateTone } from './result-shared';

const BUILDER_ROLES = new Set(['developer', 'qa', 'devops', 'docs']);
/** task statuses after which the harness has recorded the task's workspace diff */
const HAS_DIFF = new Set(['verifying', 'completed', 'needs_fix', 'escalated']);
const TONE: Record<GateTone, string> = {
  ok: 'text-emerald-700 dark:text-emerald-400', warn: 'text-amber-700 dark:text-amber-400', bad: 'text-red-700 dark:text-red-400', muted: 'muted',
};
const FILE_STATUS: Record<string, string> = { added: 'added', deleted: 'deleted', renamed: 'renamed', modified: 'modified', copied: 'copied' };

export async function ResultSection({ client, workItemId, status, tasks, canWrite }: {
  client: ServerApi; workItemId: string; status: string; tasks: TaskSummary[]; canWrite: boolean;
}) {
  const list = await settle(client.reviews.list.query({ workItemId, limit: 100 }));
  if (!list.ok) return <ErrorPanel error={list.error} context="reviews.list" />;
  const items = list.data.items;
  const primary = items.find((c) => isWorkItemResult(c, workItemId)) ?? null;
  const perTask = items.filter((c) => c !== primary);
  const detail = primary ? await settle(client.reviews.get.query({ id: primary.changeSetId })) : null;
  const importable = tasks.filter((t) => BUILDER_ROLES.has(t.role ?? '') && HAS_DIFF.has(t.status) && !perTask.some((c) => c.taskId === t.taskId));
  const done = status === 'done';
  const pr = primary ? pullRequestOf(primary.url) : null;
  // approvals on the PR head, CI of the head and the merge (QA report, stage 5/7); best effort
  const qa = pr ? await settle(client.workItems.qaReport.query({ id: workItemId })) : null;
  const gate = qa?.ok ? prGateLines(qa.data.pullRequest) : [];
  const fetchedAt = qa?.ok ? qa.data.pullRequest.fetchedAt : undefined;

  if (!primary && perTask.length === 0 && importable.length === 0) {
    return <p className="muted text-sm">{done
      ? 'No change was recorded for this work item.'
      : 'Nothing yet. The result appears here once the agents have produced and verified a change.'}</p>;
  }

  return (
    <div className="space-y-6">
      {primary ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
            <p className="text-sm">
              <Link href={`/reviews/${encodeURIComponent(primary.changeSetId)}`} className="font-medium">{primary.title}</Link>
              <span className="muted"> · <span className="mono"><span className="text-emerald-700 dark:text-emerald-400">+{primary.stats.additions}</span> <span className="text-red-700 dark:text-red-400">−{primary.stats.deletions}</span></span> in {primary.stats.files} file{primary.stats.files === 1 ? '' : 's'}, updated <Time iso={primary.updatedAt} /></span>
            </p>
            <a href={patchHref(workItemId, primary.changeSetId)} className="btn-secondary inline-flex items-center gap-1.5 !px-2.5 !py-1 text-xs no-underline" download>
              <Download className="size-3.5" aria-hidden />Download patch
            </a>
          </div>
          {primary.headCommit ? (
            <p className="muted text-xs">
              Branch <Mono>wi/{workItemId}</Mono> of the work item&apos;s integration repository, commit <Mono>{primary.headCommit.slice(0, 12)}</Mono>
              {primary.baseCommit ? <> on top of <Mono>{primary.baseCommit.slice(0, 12)}</Mono></> : null}.
            </p>
          ) : null}
          {pr ? (
            <p className="text-sm">
              <a href={pr.url} target="_blank" rel="noopener noreferrer" className="font-medium">Pull request #{pr.number}</a>
              <span className="muted"> · opened from branch <Mono>msn/wi-{workItemId}</Mono> against the default branch</span>
            </p>
          ) : null}
          {gate.length ? (
            <dl className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm" aria-label="Pull request approvals, CI and merge">
              {gate.map((l) => (
                <div key={l.label} className="contents">
                  <dt className="muted">{l.label}</dt>
                  <dd className={TONE[l.tone]}>{l.text}</dd>
                </div>
              ))}
              {fetchedAt ? <><dt className="sr-only">Checked</dt><dd className="muted col-start-2 text-xs">checked on GitHub <Time iso={fetchedAt} /></dd></> : null}
            </dl>
          ) : null}
          {!detail ? null : !detail.ok ? <ErrorPanel error={detail.error} context="reviews.get" /> : (
            <ul className="panel divide-y divide-line overflow-hidden text-sm dark:divide-line-dark">
              {detail.data.files.map((f) => (
                <li key={f.fileIndex} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 px-4 py-2">
                  <span className="min-w-0 truncate font-mono text-[13px]" title={f.newPath ?? f.oldPath ?? ''}>
                    {f.newPath ?? f.oldPath}
                    {f.status === 'renamed' && f.oldPath ? <span className="muted"> (from {f.oldPath})</span> : null}
                  </span>
                  <span className="muted whitespace-nowrap text-xs">
                    {FILE_STATUS[f.status] ?? f.status}{f.binary ? ', binary' : <>, <span className="mono"><span className="text-emerald-700 dark:text-emerald-400">+{f.additions}</span> <span className="text-red-700 dark:text-red-400">−{f.deletions}</span></span></>}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : done ? (
        <Notice tone="warn">
          The combined result was not published for this work item. The per-task changes below are what the agents produced;
          download each patch, or apply them in task order.
        </Notice>
      ) : null}

      {perTask.length ? (
        <div>
          <h3 className="mb-2">{primary ? 'Changes per task' : 'Changes'}</h3>
          <ul className="panel divide-y divide-line text-sm dark:divide-line-dark">
            {perTask.map((c) => (
              <li key={c.changeSetId} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-2.5">
                <span className="min-w-0">
                  <Link href={`/reviews/${encodeURIComponent(c.changeSetId)}`}>{c.title}</Link>
                  <span className="muted"> · <span className="mono">+{c.stats.additions} −{c.stats.deletions}</span> in {c.stats.files} file{c.stats.files === 1 ? '' : 's'}</span>
                </span>
                <a href={patchHref(workItemId, c.changeSetId)} className="text-xs" download>Download patch</a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {importable.length && canWrite ? (
        <div>
          <h3 className="mb-2">Not imported yet</h3>
          <ul className="panel divide-y divide-line text-sm dark:divide-line-dark">
            {importable.map((t) => (
              <li key={t.taskId} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-2.5">
                <span className="min-w-0">{t.title} <span className="muted">({t.role}, {t.status})</span></span>
                <ImportDiffButton taskId={t.taskId} label="Import the task's diff" />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
