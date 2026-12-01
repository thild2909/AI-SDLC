import Link from 'next/link';
import { AutoSubmitSelect } from '@/components/auto-submit-select';
import { NewChangeSet } from '@/components/reviews/new-change-set';
import { ErrorPanel } from '@/components/ui';
import { canWrite } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { formatDateTime, formatRelative } from '@/lib/format';
import { withParams, type SearchParams } from '@/lib/params';
import { listFilters, principalLabel, REVIEW_STATUSES, reviewState, type ReviewListItem } from '@/lib/reviews';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Code & Reviews' };

const STATUS_LABEL: Record<(typeof REVIEW_STATUSES)[number], string> = {
  active: 'Active', open: 'Open', changes_requested: 'Changes requested', approved: 'Approved', merged: 'Merged', closed: 'Closed',
};
const SOURCE_TEXT: Record<string, string> = { harness: 'Agent task', github_pr: 'GitHub pull request', manual: 'Pasted diff' };
const STATE_TONE = { ok: 'text-emerald-700 dark:text-emerald-400', bad: 'text-red-700 dark:text-red-400', wait: '' } as const;

export default async function Reviews({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const f = listFilters(sp);
  const client = await api();
  const [list, projects, session] = await Promise.all([
    settle(client.reviews.list.query(f.input)),
    settle(client.projects.list.query()),
    getSession(),
  ]);
  const projectName = new Map(projects.ok ? projects.data.items.map((p) => [p.projectId, p.name]) : []);
  const items = list.ok ? list.data.items : [];
  const mine = items.filter((c) => c.needsMyReview).length;

  return (
    <>
      <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1>Code &amp; reviews</h1>
          <p className="muted mt-1 max-w-[68ch] text-sm">
            Code changes from agent tasks and pull requests.
            {list.ok ? <> {items.length} {STATUS_LABEL[f.status].toLowerCase()}{f.needsMyReview ? ' waiting for you' : mine ? `, ${mine} waiting for your review` : ''}.</> : null}
          </p>
        </div>
        {canWrite(session) ? <NewChangeSet /> : null}
      </header>

      <div className="mb-4 border-b border-line dark:border-line-dark">
      <nav aria-label="Review status" className="-mb-px flex gap-1 overflow-x-auto overflow-y-hidden pb-px">
        {REVIEW_STATUSES.map((s) => (
          <Link key={s} href={`/reviews${withParams(sp, { status: s === 'active' ? undefined : s })}`} aria-current={f.status === s ? 'page' : undefined} className="tab">{STATUS_LABEL[s]}</Link>
        ))}
      </nav>
      </div>

      <form method="get" className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-3" aria-label="Filter change sets">
        {f.status !== 'active' ? <input type="hidden" name="status" value={f.status} /> : null}
        {f.needsMyReview ? <input type="hidden" name="mine" value="1" /> : null}
        <AutoSubmitSelect name="project" value={f.projectId ?? ''} label="Project" className="min-w-44">
          <option value="">All projects</option>
          {projects.ok ? projects.data.items.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>) : null}
          {f.projectId && !projectName.has(f.projectId) ? <option value={f.projectId}>{f.projectId}</option> : null}
        </AutoSubmitSelect>
        <Link href={`/reviews${withParams(sp, { mine: f.needsMyReview ? undefined : '1' })}`} role="switch" aria-checked={f.needsMyReview}
          className="flex items-center gap-2 text-sm text-ink no-underline hover:no-underline dark:text-zinc-100">
          <span aria-hidden className={`relative inline-block h-4 w-7 rounded-full transition-colors ${f.needsMyReview ? 'bg-ink dark:bg-white' : 'bg-zinc-300 dark:bg-zinc-600'}`}>
            <span className={`absolute top-0.5 size-3 rounded-full bg-white transition-all dark:bg-canvas-dark ${f.needsMyReview ? 'left-3.5' : 'left-0.5'}`} />
          </span>
          Only waiting for my review
        </Link>
        <noscript><button className="btn-secondary">Apply</button></noscript>
      </form>

      {!list.ok ? <ErrorPanel error={list.error} context="reviews.list" /> : items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-line px-6 py-10 text-center text-sm dark:border-line-dark">
          {f.needsMyReview ? <p>Nothing is waiting for your review.</p> : (
            <>
              <p>No {STATUS_LABEL[f.status].toLowerCase()} change sets{f.projectId ? ` in ${projectName.get(f.projectId) ?? f.projectId}` : ''}.</p>
              <p className="muted mx-auto mt-1 max-w-md">A change set is created when an agent task finishes, or when you import a pull request or paste a diff.</p>
            </>
          )}
        </div>
      ) : (
        <div className="-mx-4 overflow-x-auto px-4" role="region" aria-label="Change sets" tabIndex={0}>
          <table className="w-full min-w-[760px] border-collapse text-sm">
            <caption className="sr-only">Change sets</caption>
            <colgroup><col /><col className="w-48" /><col className="w-36" /><col className="w-16" /><col className="w-24" /></colgroup>
            <thead>
              <tr className="border-b border-line text-left text-xs text-zinc-500 dark:border-line-dark dark:text-zinc-400">
                <th scope="col" className="py-2 pr-4 font-medium">Change</th>
                <th scope="col" className="py-2 pr-4 font-medium">Review</th>
                <th scope="col" className="py-2 pr-4 font-medium">Size</th>
                <th scope="col" className="py-2 pr-4 font-medium">Risk</th>
                <th scope="col" className="py-2 text-right font-medium">Updated</th>
              </tr>
            </thead>
            <tbody>{items.map((c) => <Row key={c.changeSetId} c={c} project={projectName.get(c.projectId) ?? c.projectId} />)}</tbody>
          </table>
        </div>
      )}
    </>
  );
}

function Row({ c, project }: { c: ReviewListItem; project: string }) {
  const st = reviewState(c);
  const total = c.stats.additions + c.stats.deletions;
  const addPct = total ? Math.max(4, Math.round((c.stats.additions / total) * 100)) : 0;
  return (
    <tr className="group border-b border-zinc-100 align-top last:border-0 dark:border-zinc-800">
      <td className="py-3.5 pr-4">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <Link href={`/reviews/${encodeURIComponent(c.changeSetId)}`} className="text-[15px] font-medium text-ink no-underline group-hover:underline dark:text-zinc-100">{c.title}</Link>
          {c.needsMyReview ? <span className="text-xs font-medium text-amber-700 dark:text-amber-400">Your review</span> : null}
        </div>
        <p className="muted mt-0.5 text-[13px]">
          {SOURCE_TEXT[c.source] ?? c.source} by {principalLabel(c.author)} in {project}
          {c.currentRevision > 1 ? `, revision ${c.currentRevision}` : ''}
          {c.taskId ? <>, <Link href={`/tasks/${encodeURIComponent(c.taskId)}`} className="text-inherit">task</Link></> : null}
        </p>
      </td>
      <td className="py-3.5 pr-4">
        <p className={STATE_TONE[st.tone]}>{st.text}</p>
        {st.detail ? <p className="muted text-xs">{st.detail}</p> : null}
        {c.openThreads ? <p className="text-xs text-amber-700 dark:text-amber-400">{c.openThreads} open thread{c.openThreads === 1 ? '' : 's'}</p> : null}
      </td>
      <td className="py-3.5 pr-4">
        <p className="tabular-nums"><span className="text-emerald-700 dark:text-emerald-400">+{c.stats.additions}</span> <span className="text-red-700 dark:text-red-400">−{c.stats.deletions}</span></p>
        {total ? (
          <span aria-hidden className="mt-1 flex h-1 w-24 overflow-hidden rounded-full bg-red-500/70 dark:bg-red-400/70">
            <span className="h-full bg-emerald-600 dark:bg-emerald-400" style={{ width: `${addPct}%` }} />
          </span>
        ) : null}
        <p className="muted text-xs">{c.stats.files} file{c.stats.files === 1 ? '' : 's'}</p>
      </td>
      <td className="py-3.5 pr-4 tabular-nums">
        {/^T[2-4]$/.test(c.riskTier) ? <span className={c.riskTier === 'T2' ? 'text-amber-700 dark:text-amber-400' : 'text-red-700 dark:text-red-400'}>{c.riskTier}</span> : <span className="text-zinc-400 dark:text-zinc-500">{c.riskTier}</span>}
      </td>
      <td className="py-3.5 text-right whitespace-nowrap text-zinc-500 dark:text-zinc-400">
        <time dateTime={c.updatedAt} title={formatDateTime(c.updatedAt)}>{formatRelative(c.updatedAt)}</time>
      </td>
    </tr>
  );
}
