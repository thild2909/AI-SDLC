import Link from 'next/link';
import { BackLink, Badge, Empty, ErrorPanel, PageHeader, PillNav } from '@/components/ui';
import { BACKLOG_SORTS, LEVEL_LABEL, PRIORITY_LABEL, ROLLUP_LABEL, flattenTree, sortTree, type BacklogSort, type Level, type Priority } from '@/lib/backlog';
import { canOnAnyProject } from '@/lib/permissions';
import { settle } from '@/lib/errors';
import { formatRelative } from '@/lib/format';
import { firstOf, withParams, type SearchParams } from '@/lib/params';
import { scopedProjectId } from '@/lib/server/project-scope';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';
import { STAGE_LABEL, type WorkStatus } from '@/lib/work';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Backlog' };

const SORT_LABEL: Record<BacklogSort, string> = { priority: 'Priority', value: 'Business value', created: 'Newest', status: 'Status' };
const LEVEL_TEXT: Record<string, string> = { epic: 'text-violet-700 dark:text-violet-300', feature: 'text-sky-700 dark:text-sky-300', story: 'text-zinc-500 dark:text-zinc-400' };
const PRIORITY_TEXT: Record<string, string> = { must: 'font-semibold text-red-700 dark:text-red-400', should: 'text-amber-700 dark:text-amber-400', could: 'text-zinc-600 dark:text-zinc-300', wont: 'text-zinc-400 line-through dark:text-zinc-500' };

interface Rollup { status: string; stories: number; done: number; closed: number; progress: number }

export default async function BacklogPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const sort = firstOf(sp.sort, BACKLOG_SORTS) ?? 'priority';
  const client = await api();
  const [projects, session] = await Promise.all([settle(client.projects.list.query()), getSession()]);
  if (!projects.ok) return <><PageHeader title="Backlog" /><ErrorPanel error={projects.error} context="projects.list" /></>;
  const items = projects.data.items;
  if (!items.length) return <><PageHeader title="Backlog" /><Empty>No projects yet. <Link href="/projects">Create a project first</Link>.</Empty></>;
  // The backlog is per project: the header's shared choice, or the first project when it is "All projects".
  const scoped = await scopedProjectId(sp);
  const projectId = scoped && items.some((p) => p.projectId === scoped) ? scoped : items[0]!.projectId;
  const tree = await settle(client.backlog.tree.query({ projectId }));
  const canCreate = canOnAnyProject(session, 'work.write');
  const newHref = (level: Level) => `/work/new?projectId=${encodeURIComponent(projectId)}&level=${level}`;

  const rows = tree.ok ? flattenTree(sortTree(tree.data.roots, sort)) : [];
  const titles = new Map(rows.map((r) => [r.node.item.workItemId, r.node.item.title]));

  return (
    <>
      <BackLink href="/work" label="Work items" />
      <PageHeader title="Product backlog" subtitle="Epics and features group the stories the agents deliver. Container status is rolled up from their stories; open an epic or feature for its PRD."
        actions={canCreate ? <>
          <Link href={newHref('epic')} className="btn-secondary">New epic</Link>
          <Link href={newHref('feature')} className="btn-secondary">New feature</Link>
          <Link href={newHref('story')} className="btn">New story</Link>
        </> : null} />

      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-zinc-600 dark:text-zinc-300">
          <span className="font-medium text-ink dark:text-zinc-100">{items.find((p) => p.projectId === projectId)?.name ?? projectId}</span>
          {projectId !== scoped ? <span className="muted"> · pick a project in the header to change it</span> : null}
        </p>
        <PillNav label="Sort backlog" items={BACKLOG_SORTS.map((s) => ({ href: `/backlog${withParams(sp, { sort: s })}`, label: SORT_LABEL[s], active: s === sort }))} />
      </div>

      {!tree.ok ? <ErrorPanel error={tree.error} context="backlog.tree" /> : rows.length === 0 ? (
        <Empty>This project has no backlog items yet.{canCreate ? <> <Link href={newHref('epic')}>Create an epic</Link> or <Link href={newHref('story')}>a story</Link>.</> : null}</Empty>
      ) : (
        <div className="-mx-4 overflow-x-auto px-4" role="region" aria-label="Backlog" tabIndex={0}>
          <table className="w-full min-w-[820px] border-collapse text-sm">
            <caption className="sr-only">Backlog sorted by {SORT_LABEL[sort].toLowerCase()}</caption>
            <thead>
              <tr className="border-b border-line text-left text-xs text-zinc-500 dark:border-line-dark dark:text-zinc-400">
                <th scope="col" className="py-2 pr-4 font-medium">Item</th>
                <th scope="col" className="w-24 py-2 pr-4 font-medium">Priority</th>
                <th scope="col" className="w-20 py-2 pr-4 font-medium">Value</th>
                <th scope="col" className="w-48 py-2 pr-4 font-medium">Status</th>
                <th scope="col" className="w-40 py-2 pr-4 font-medium">Depends on</th>
                <th scope="col" className="w-24 py-2 text-right font-medium">Updated</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ node, depth }) => {
                const w = node.item;
                const container = node.level !== 'story';
                const href = container ? `/backlog/${encodeURIComponent(w.workItemId)}` : `/work/${encodeURIComponent(w.workItemId)}`;
                const r = node.rollup as Rollup | null;
                return (
                  <tr key={w.workItemId} className="border-b border-zinc-100 align-top last:border-0 dark:border-zinc-800">
                    <td className="py-2.5 pr-4">
                      <div className="flex min-w-0 items-baseline gap-2" style={{ paddingLeft: `${depth * 1.5}rem` }}>
                        <span className={`w-14 shrink-0 text-[11px] font-semibold tracking-wide uppercase ${LEVEL_TEXT[node.level] ?? ''}`}>{LEVEL_LABEL[node.level as Level] ?? node.level}</span>
                        <Link href={href} className={`${container ? 'font-medium' : ''} text-ink no-underline hover:underline dark:text-zinc-100`} title={w.workItemId}>{w.title}</Link>
                      </div>
                    </td>
                    <td className={`py-2.5 pr-4 ${w.priority ? PRIORITY_TEXT[w.priority] : 'text-zinc-400'}`}>{w.priority ? PRIORITY_LABEL[w.priority as Priority] : '-'}</td>
                    <td className="py-2.5 pr-4 tabular-nums">{w.valueScore ?? <span className="text-zinc-400">-</span>}</td>
                    <td className="py-2.5 pr-4">
                      {r ? (
                        <span title={`${r.done} of ${r.stories - r.closed} open stories done`}>
                          <Badge value={r.status === 'done' ? 'done' : r.status === 'in_progress' ? 'in_progress' : r.status === 'closed' ? 'cancelled' : 'pending'} label={ROLLUP_LABEL[r.status] ?? r.status} />
                          {r.stories ? <span className="muted ml-2 text-xs tabular-nums">{r.done}/{r.stories - r.closed} done</span> : null}
                        </span>
                      ) : <Badge value={w.status} label={STAGE_LABEL[w.status as WorkStatus] ?? w.status} />}
                    </td>
                    <td className="py-2.5 pr-4 text-xs">
                      {node.dependsOn.length ? node.dependsOn.map((d) => <span key={d} className="block truncate" title={d}>{titles.get(d) ?? d}</span>) : <span className="text-zinc-400">-</span>}
                    </td>
                    <td className="py-2.5 text-right text-xs whitespace-nowrap text-zinc-500 dark:text-zinc-400">{formatRelative(w.updatedAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
