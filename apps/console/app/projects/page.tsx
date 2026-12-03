import Link from 'next/link';
import { CreateProjectForm } from '@/components/projects/forms';
import { ErrorPanel } from '@/components/ui';
import { Pencil, Trash2 } from 'lucide-react';
import { canDeleteProjects, canManageProjects } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { formatDateTime, formatRelative } from '@/lib/format';
import { first, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';
import { projectActivity, type ProjectActivity } from '@/lib/work';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Projects' };

/** Work items sampled for the per-project activity (platform page cap). */
const SAMPLE = 200;
const NONE: ProjectActivity = { inFlight: 0, waitingOnPeople: 0, done: 0, lastUpdated: null };

export default async function Projects({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const client = await api();
  const [list, work, session] = await Promise.all([
    settle(client.projects.list.query()),
    settle(client.workItems.list.query({ limit: SAMPLE })),
    getSession(),
  ]);
  const canCreate = canManageProjects(session);
  const canDelete = canDeleteProjects(session);
  const creating = canCreate && first(sp.new) === '1';
  const activity = work.ok ? projectActivity(work.data.items) : new Map<string, ProjectActivity>();
  const partial = work.ok && !!work.data.nextCursor;
  // Most active first: waiting on people, then in flight, then most recently touched.
  const projects = list.ok ? [...list.data.items].sort((a, b) => {
    const x = activity.get(a.projectId) ?? NONE; const y = activity.get(b.projectId) ?? NONE;
    return y.waitingOnPeople - x.waitingOnPeople || y.inFlight - x.inFlight || (y.lastUpdated ?? b.createdAt).localeCompare(x.lastUpdated ?? a.createdAt) || a.name.localeCompare(b.name);
  }) : [];
  const totals = [...activity.values()].reduce((t, a) => ({ inFlight: t.inFlight + a.inFlight, waiting: t.waiting + a.waitingOnPeople }), { inFlight: 0, waiting: 0 });

  return (
    <>
      <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1>Projects</h1>
          {list.ok && projects.length ? (
            <p className="muted mt-1 text-sm">
              {projects.length} project{projects.length === 1 ? '' : 's'}, {totals.inFlight} work item{totals.inFlight === 1 ? '' : 's'} in flight
              {totals.waiting ? <>, {totals.waiting} waiting on a person</> : null}.
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          {list.ok && projects.length ? <Link href="/request" className="btn-secondary">Build a whole product</Link> : null}
          {canCreate && !creating ? <Link href="/projects?new=1" className="btn">New project</Link> : null}
        </div>
      </header>

      {creating ? (
        <section aria-labelledby="h-new" className="mb-10 border-l-[3px] border-ink pl-5 dark:border-white">
          <div className="mb-3 flex items-baseline justify-between gap-4">
            <h2 id="h-new" className="text-lg font-semibold">New project</h2>
            <Link href="/projects" className="muted text-sm">Close</Link>
          </div>
          <p className="muted mb-4 max-w-[68ch] text-sm">A project groups work items, the repositories agents may change, and the minimum risk tier their tasks run at.</p>
          <CreateProjectForm />
        </section>
      ) : null}

      {!list.ok ? <ErrorPanel error={list.error} context="projects.list" /> : projects.length === 0 ? (
        <div className="rounded-xl border border-dashed border-line px-6 py-12 text-center dark:border-line-dark">
          <p className="text-[15px] font-medium">No projects yet</p>
          <p className="muted mx-auto mt-1 max-w-md text-sm">Create a project, connect its repository, then file the first work item for the agents.</p>
          {canCreate ? <Link href="/projects?new=1" className="btn mt-5">Create the first project</Link> : <p className="muted mt-4 text-sm">Creating projects needs the lead or admin role.</p>}
        </div>
      ) : (
        <>
          <div className="-mx-4 overflow-x-auto px-4" role="region" aria-label="Projects" tabIndex={0}>
            <table className="w-full min-w-[680px] border-collapse text-sm">
              <caption className="sr-only">Projects and their current work</caption>
              <colgroup><col /><col className="w-28" /><col className="w-36" /><col className="w-24" /><col className="w-24" /><col className="w-28" />{canCreate ? <col className="w-20" /> : null}</colgroup>
              <thead>
                <tr className="border-b border-line text-left text-xs text-zinc-500 dark:border-line-dark dark:text-zinc-400">
                  <th scope="col" className="py-2 pr-4 font-medium">Project</th>
                  <th scope="col" className="py-2 pr-4 text-right font-medium">In flight</th>
                  <th scope="col" className="py-2 pr-4 text-right font-medium">Waiting on a person</th>
                  <th scope="col" className="py-2 pr-4 text-right font-medium">Done</th>
                  <th scope="col" className="py-2 pr-4 font-medium">Risk floor</th>
                  <th scope="col" className="py-2 text-right font-medium">Last activity</th>
                  {canCreate ? <th scope="col" className="py-2 text-right font-medium"><span className="sr-only">Actions</span></th> : null}
                </tr>
              </thead>
              <tbody>
                {projects.map((p) => {
                  const a = activity.get(p.projectId) ?? NONE;
                  const href = `/projects/${encodeURIComponent(p.projectId)}`;
                  const last = a.lastUpdated ?? p.createdAt;
                  return (
                    <tr key={p.projectId} className="group border-b border-zinc-100 last:border-0 dark:border-zinc-800">
                      <td className="py-4 pr-4">
                        <Link href={href} className="text-[15px] font-medium text-ink no-underline group-hover:underline dark:text-zinc-100">{p.name}</Link>
                        {p.status !== 'active' ? <span className="muted ml-2 text-xs">{p.status}</span> : null}
                        <p className="muted mt-0.5 text-xs">{p.policyProfile} policy</p>
                      </td>
                      <td className="py-4 pr-4 text-right tabular-nums">
                        {a.inFlight ? <Link href={`/work?projectId=${encodeURIComponent(p.projectId)}`} className="text-inherit no-underline hover:underline">{a.inFlight}</Link> : <span className="text-zinc-300 dark:text-zinc-600">0</span>}
                      </td>
                      <td className="py-4 pr-4 text-right tabular-nums">
                        {a.waitingOnPeople ? <Link href={`/work?projectId=${encodeURIComponent(p.projectId)}`} title="Questions and approvals waiting on people" className="font-medium text-amber-700 no-underline hover:underline dark:text-amber-400">{a.waitingOnPeople}</Link> : <span className="text-zinc-300 dark:text-zinc-600">0</span>}
                      </td>
                      <td className="py-4 pr-4 text-right tabular-nums">{a.done ? a.done : <span className="text-zinc-300 dark:text-zinc-600">0</span>}</td>
                      <td className="py-4 pr-4 tabular-nums">{p.defaultRiskFloor}</td>
                      <td className="py-4 text-right whitespace-nowrap text-zinc-500 dark:text-zinc-400">
                        <time dateTime={last} title={formatDateTime(last)}>{formatRelative(last)}</time>
                      </td>
                      {canCreate ? (
                        <td className="py-4 pl-2 text-right whitespace-nowrap">
                          {p.status === 'deleting' ? <span className="muted text-xs">Deleting…</span> : (
                            <span className="inline-flex gap-0.5 opacity-60 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                              <Link href={`${href}?view=settings#edit`} className="btn-ghost !size-7 !p-0" aria-label={`Edit ${p.name}`} title="Edit"><Pencil className="size-3.5" aria-hidden /></Link>
                              {canDelete ? <Link href={`${href}?view=settings#delete`} className="btn-ghost !size-7 !p-0 text-red-600 dark:text-red-400" aria-label={`Delete ${p.name}`} title="Delete"><Trash2 className="size-3.5" aria-hidden /></Link> : null}
                            </span>
                          )}
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {!work.ok ? <p className="muted mt-3 text-xs">Work counts are unavailable: {work.error.message}</p>
            : partial ? <p className="muted mt-3 text-xs">Counts cover the {SAMPLE} most recently updated work items.</p> : null}
        </>
      )}
    </>
  );
}
