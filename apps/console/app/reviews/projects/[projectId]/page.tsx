import Link from 'next/link';
import { CodeBrowser } from '@/components/code/code-browser';
import { ErrorPanel } from '@/components/ui';
import { canWrite } from '@/lib/auth';
import { getSession } from '@/lib/server/session';
import { settle } from '@/lib/errors';
import { first, type SearchParams } from '@/lib/params';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Code' };

const ACTIVE = new Set(['open', 'changes_requested', 'approved']);

/**
 * Code of one project (full-bleed): the files of a change set in a code browser. `?cs=` picks the change set (default:
 * the most recently updated active one, else the latest); `?file=` the open file; `?view=preview` the running app.
 */
export default async function ProjectCode({ params, searchParams }: { params: Promise<{ projectId: string }>; searchParams: Promise<SearchParams> }) {
  const { projectId } = await params;
  const sp = await searchParams;
  const client = await api();
  const [list, projects, session] = await Promise.all([
    settle(client.reviews.list.query({ projectId, limit: 500 })),
    settle(client.projects.list.query()),
    getSession(),
  ]);
  const projectName = (projects.ok ? projects.data.items.find((p) => p.projectId === projectId)?.name : undefined) ?? projectId;
  const shell = (body: React.ReactNode) => (
    <div className="mx-auto w-full max-w-[960px] px-4 py-6 sm:px-6 md:px-10 md:py-10">
      <Link href="/reviews" className="muted text-sm">← Code</Link>
      <h1 className="mt-2 mb-6">{projectName}</h1>
      {body}
    </div>
  );
  if (!list.ok) return shell(<ErrorPanel error={list.error} context="reviews.list" />);
  const sets = [...list.data.items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  if (!sets.length) return shell(<p className="muted text-sm">This project has no code yet.</p>);

  const wanted = first(sp.cs);
  const pick = sets.find((c) => c.changeSetId === wanted) ?? sets.find((c) => ACTIVE.has(c.status)) ?? sets[0]!;
  const d = await settle(client.reviews.get.query({ id: pick.changeSetId }));
  if (!d.ok) return shell(<ErrorPanel error={d.error} context="reviews.get" />);
  const cs = d.data.changeSet;

  return (
    <CodeBrowser
      key={`${cs.changeSetId}:${d.data.revision.revision}`}
      projectId={projectId}
      projectName={projectName}
      changeSets={sets.map((c) => ({ changeSetId: c.changeSetId, title: c.title, status: c.status, updatedAt: c.updatedAt, needsMyReview: c.needsMyReview }))}
      current={{
        changeSetId: cs.changeSetId, title: cs.title, status: cs.status, revision: d.data.revision.revision, revisions: d.data.revisions.length,
        author: cs.author, url: cs.url ?? null, additions: d.data.revision.stats.additions, deletions: d.data.revision.stats.deletions,
      }}
      files={d.data.files}
      initialFile={first(sp.file) ?? null}
      initialView={first(sp.view) ?? null}
      canWrite={canWrite(session)}
    />
  );
}
