import Link from 'next/link';
import { ProjectGrid } from '@/components/code/project-grid';
import { NewChangeSet } from '@/components/reviews/new-change-set';
import { ErrorPanel } from '@/components/ui';
import { canWrite } from '@/lib/auth';
import { codeProjects } from '@/lib/code-browser';
import { settle } from '@/lib/errors';
import { formatDateTime, formatRelative } from '@/lib/format';
import { principalLabel } from '@/lib/reviews';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Code & Reviews' };

/**
 * Code & Reviews: every project that has code (at least one change set) as a card. A card opens the project's code
 * browser (/reviews/projects/[projectId]); change sets waiting for the viewer's review are listed above the cards.
 */
export default async function Reviews() {
  const client = await api();
  const [list, projects, session] = await Promise.all([
    settle(client.reviews.list.query({ limit: 500 })),
    settle(client.projects.list.query()),
    getSession(),
  ]);
  const names = new Map(projects.ok ? projects.data.items.map((p) => [p.projectId, p.name]) : []);
  const items = list.ok ? list.data.items : [];
  const withCode = codeProjects(items, names);
  const waiting = items.filter((c) => c.needsMyReview).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const action = canWrite(session) ? <NewChangeSet /> : null;

  if (!list.ok) return <><h1 className="mb-6">Code</h1><ErrorPanel error={list.error} context="reviews.list" /></>;
  if (withCode.length === 0) {
    return (
      <>
        <header className="mb-10 flex flex-wrap items-center justify-between gap-4"><h1>Code</h1>{action}</header>
        <div className="rounded-xl border border-dashed border-line px-6 py-12 text-center text-sm dark:border-line-dark">
          <p>No project has code yet.</p>
          <p className="muted mx-auto mt-1 max-w-md">Code shows up here when an agent task finishes, or when you import a pull request or paste a diff.</p>
        </div>
      </>
    );
  }

  return (
    <div className="mx-auto max-w-[960px]">
      <ProjectGrid projects={withCode} action={action} />
      {waiting.length ? (
        <section aria-labelledby="h-waiting" className="mt-10">
          <h2 id="h-waiting" className="mb-2 text-sm font-medium">Waiting for your review</h2>
          <ul className="divide-y divide-line rounded-xl border border-line dark:divide-line-dark dark:border-line-dark">
            {waiting.map((c) => (
              <li key={c.changeSetId} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-2.5 text-sm">
                <span className="min-w-0">
                  <Link href={`/reviews/${encodeURIComponent(c.changeSetId)}`} className="font-medium text-ink dark:text-zinc-100">{c.title}</Link>
                  <span className="muted"> · {names.get(c.projectId) ?? c.projectId} · by {principalLabel(c.author)}</span>
                </span>
                <span className="muted shrink-0 text-xs tabular-nums">
                  <span className="text-emerald-700 dark:text-emerald-400">+{c.stats.additions}</span> <span className="text-red-700 dark:text-red-400">−{c.stats.deletions}</span>
                  {' · '}<time dateTime={c.updatedAt} title={formatDateTime(c.updatedAt)}>{formatRelative(c.updatedAt)}</time>
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
