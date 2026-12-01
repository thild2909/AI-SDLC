import { GitPullRequest } from 'lucide-react';
import Link from 'next/link';
import { NewChangeSet } from '@/components/reviews/new-change-set';
import { Badge, Empty, ErrorPanel, Level, Mono, PageHeader, TableWrap, Time } from '@/components/ui';
import { canWrite } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { withParams, type SearchParams } from '@/lib/params';
import { approvalSummary, listFilters, principalLabel, REVIEW_STATUSES } from '@/lib/reviews';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Code & Reviews' };

const SOURCE_LABEL: Record<string, string> = { harness: 'Harness', github_pr: 'GitHub PR', manual: 'Manual' };

export default async function Reviews({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const f = listFilters(sp);
  const session = await getSession();
  const client = await api();
  const list = await settle(client.reviews.list.query(f.input));
  const tab = (label: string, patch: Record<string, string | undefined>, current: boolean) => (
    <Link key={label} href={`/reviews${withParams(sp, patch)}`} aria-current={current ? 'page' : undefined}
      className={`rounded-md px-3 py-1.5 text-sm no-underline ${current ? 'bg-indigo-600 text-white dark:bg-indigo-500' : 'bg-white ring-1 ring-zinc-300 dark:bg-zinc-900 dark:ring-zinc-700'}`}>{label}</Link>
  );
  return (
    <>
      <PageHeader title={<span className="inline-flex items-center gap-2"><GitPullRequest aria-hidden="true" className="size-6" /> Code & Reviews</span>}
        subtitle="Change sets from harness workspace diffs and GitHub pull requests: diff, inline threads, Code Review Agent findings, AC traceability and security evidence (G4/GD)."
        actions={canWrite(session) ? <NewChangeSet /> : null} />
      <nav aria-label="Status" className="mb-2 flex flex-wrap gap-2">
        {REVIEW_STATUSES.map((s) => tab(s === 'active' ? 'Active' : s.replace('_', ' ').replace(/^./, (c) => c.toUpperCase()), { status: s }, f.status === s))}
      </nav>
      <div className="mb-6 flex flex-wrap items-end gap-3">
        <nav aria-label="Reviewer" className="flex gap-2">
          {tab('All', { mine: undefined }, !f.needsMyReview)}
          {tab('Needs my review', { mine: '1' }, f.needsMyReview)}
        </nav>
        <form action="/reviews" className="flex items-end gap-2" aria-label="Filter by project">
          <input type="hidden" name="status" value={f.status} />
          {f.needsMyReview ? <input type="hidden" name="mine" value="1" /> : null}
          <label className="flex flex-col gap-1 text-sm">Project <input name="project" defaultValue={f.projectId ?? ''} className="font-mono" placeholder="project id" /></label>
          <button className="btn-secondary">Filter</button>
        </form>
      </div>
      {!list.ok ? <ErrorPanel error={list.error} context="reviews.list" /> : list.data.items.length === 0 ? (
        <Empty>{f.needsMyReview ? 'Nothing is waiting for your review.' : 'No change sets match. A change set is created automatically when a harness task completes, or with “New change set”.'}</Empty>
      ) : (
        <TableWrap label="Change sets">
          <table className="tbl">
            <thead><tr><th scope="col">Change</th><th scope="col">Status</th><th scope="col">Tier</th><th scope="col">Approval</th><th scope="col">Size</th><th scope="col">Threads</th><th scope="col">Updated</th></tr></thead>
            <tbody>
              {list.data.items.map((c) => (
                <tr key={c.changeSetId}>
                  <td className="min-w-64">
                    <Link href={`/reviews/${encodeURIComponent(c.changeSetId)}`} className="font-medium">{c.title}</Link>
                    {c.needsMyReview ? <span className="ml-2"><Badge value="needs review" tone="info" /></span> : null}
                    <div className="muted mt-0.5 flex flex-wrap gap-x-2 text-xs">
                      <span>{SOURCE_LABEL[c.source] ?? c.source}</span><span>by {principalLabel(c.author)}</span>
                      {c.taskId ? <Mono>{c.taskId}</Mono> : null}<span>project {c.projectId}</span><span>r{c.currentRevision}</span>
                    </div>
                  </td>
                  <td><Badge value={c.status} /></td>
                  <td><Level value={c.riskTier} /></td>
                  <td className="text-xs">{approvalSummary(c.approval)}</td>
                  <td className="mono whitespace-nowrap"><span className="text-emerald-700 dark:text-emerald-300">+{c.stats.additions}</span> <span className="text-red-700 dark:text-red-300">−{c.stats.deletions}</span> · {c.stats.files} file(s)</td>
                  <td>{c.openThreads ? <Badge value="open" label={`${c.openThreads} open`} /> : <span className="muted">—</span>}</td>
                  <td><Time iso={c.updatedAt} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      )}
    </>
  );
}
