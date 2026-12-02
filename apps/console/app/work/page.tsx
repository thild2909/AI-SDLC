import { ArrowLeft, ArrowRight, Columns3, List, Plus } from 'lucide-react';
import Link from 'next/link';
import { IssueBoard, IssueList, ViewSwitch, type IssueGroup, type IssueItem } from '@/components/issues/views';
import { ErrorPanel } from '@/components/ui';
import { WorkListFilters } from '@/components/work/list-filters';
import { canOnAnyProject } from '@/lib/permissions';
import { settle } from '@/lib/errors';
import { first, firstOf, withParams, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';
import { CLOSED, HUMAN_GATES, PIPELINE, STAGE_LABEL, WORK_STATUSES, isInFlight, type WorkStatus } from '@/lib/work';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Work items' };

const TIERS = ['T0', 'T1', 'T2', 'T3', 'T4'] as const;
/** Items per page (platform page cap): enough to group a project's whole pipeline on one screen. */
const PAGE = 200;

/** Saved views (issue-tracker style): which stages a view shows. */
const VIEWS = [
  { id: 'all', label: 'All', keep: () => true },
  { id: 'needs-you', label: 'Needs you', keep: (s: string) => HUMAN_GATES.has(s) },
  { id: 'active', label: 'In flight', keep: (s: string) => isInFlight(s) },
  { id: 'done', label: 'Done', keep: (s: string) => s === 'done' },
  { id: 'closed', label: 'Closed', keep: (s: string) => (CLOSED as readonly string[]).includes(s) },
] as const;
type ViewId = (typeof VIEWS)[number]['id'];

export default async function WorkItems({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const projectId = first(sp.projectId);
  const status = firstOf(sp.status, WORK_STATUSES);
  const riskTier = firstOf(sp.riskTier, TIERS);
  const cursor = first(sp.cursor);
  const layout = first(sp.layout) === 'board' ? 'board' : 'list';
  const viewId = (VIEWS.find((v) => v.id === first(sp.view))?.id ?? 'all') as ViewId;
  const view = VIEWS.find((v) => v.id === viewId)!;
  const client = await api();
  // only stories run the delivery lifecycle: epics / features live in the backlog (/backlog)
  const scope = { ...(projectId ? { projectId } : {}), ...(riskTier ? { riskTier } : {}), level: 'story' as const };
  const [list, projects, session] = await Promise.all([
    settle(client.workItems.list.query({ ...scope, ...(status ? { status } : {}), ...(cursor ? { cursor } : {}), limit: PAGE })),
    settle(client.projects.list.query()),
    getSession(),
  ]);
  const projectItems = projects.ok ? projects.data.items.map((p) => ({ projectId: p.projectId, name: p.name })) : [];
  const names = new Map(projectItems.map((p) => [p.projectId, p.name]));
  const projectName = (id: string) => names.get(id) ?? id;
  const canCreate = canOnAnyProject(session, 'work.write');
  const createHref = canCreate ? `/work/new${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}` : undefined;

  const all: IssueItem[] = list.ok ? list.data.items.map((w) => ({
    workItemId: w.workItemId, title: w.title, description: w.description, kind: w.kind, status: w.status, riskTier: w.riskTier,
    autonomy: w.autonomy, projectId: w.projectId, ambiguityScore: w.ambiguityScore ?? null, updatedAt: w.updatedAt,
  })) : [];
  const countIn = (keep: (s: string) => boolean) => all.filter((w) => keep(w.status)).length;
  const items = all.filter((w) => view.keep(w.status));
  const order: WorkStatus[] = status ? [status] : [...PIPELINE, ...CLOSED].filter((s) => view.keep(s));
  const groups: IssueGroup[] = order.map((s) => ({ status: s, items: items.filter((w) => w.status === s) }));
  // Board: every stage of the view as a column (closed stages only when something is in them).
  const boardGroups = groups.filter((g) => g.items.length > 0 || (PIPELINE as readonly string[]).includes(g.status));
  const link = (patch: Record<string, string | undefined>) => `/work${withParams(sp, { cursor: undefined, ...patch })}`;

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <nav aria-label="Views" className="flex flex-wrap items-center gap-0.5">
          {VIEWS.map((v) => {
            const on = v.id === viewId;
            const n = countIn(v.keep);
            return (
              <Link key={v.id} href={link({ view: v.id === 'all' ? undefined : v.id, status: undefined })} aria-current={on ? 'page' : undefined}
                className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-body no-underline transition-colors hover:no-underline ${on ? 'bg-selected font-medium text-ink dark:bg-selected-dark dark:text-zinc-50' : 'text-zinc-500 hover:bg-hover hover:text-ink dark:text-zinc-400 dark:hover:bg-hover-dark dark:hover:text-zinc-50'}`}>
                {v.label}{list.ok ? <span className={`text-caption tabular-nums ${v.id === 'needs-you' && n > 0 ? 'text-orange-600 dark:text-orange-400' : 'text-zinc-400 dark:text-zinc-500'}`}>{n}</span> : null}
              </Link>
            );
          })}
        </nav>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <ViewSwitch items={[
            { href: link({ layout: undefined }), label: 'List', icon: <List className="size-3.5" aria-hidden />, active: layout === 'list' },
            { href: link({ layout: 'board' }), label: 'Board', icon: <Columns3 className="size-3.5" aria-hidden />, active: layout === 'board' },
          ]} />
          <Link href={`/backlog${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`} className="btn-secondary !h-7 !px-2.5 !text-label">Backlog</Link>
          {createHref ? <Link href={createHref} className="btn !h-7 !px-2.5 !text-label"><Plus className="size-3.5" aria-hidden />New work item</Link> : null}
        </div>
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-3 border-b border-line pb-3 dark:border-line-dark">
        <WorkListFilters projects={projectItems} projectId={projectId} riskTier={riskTier} status={status} />
        {status ? (
          <span className="inline-flex h-6 items-center gap-1.5 rounded-md bg-zinc-100 pr-1 pl-2 text-caption dark:bg-white/[0.08]">
            <span className="muted">Stage</span><span className="font-medium">{STAGE_LABEL[status]}</span>
            <Link href={link({ status: undefined })} className="grid size-4 place-items-center rounded text-zinc-500 no-underline hover:bg-zinc-200 hover:no-underline dark:hover:bg-white/10" aria-label="Clear stage filter">×</Link>
          </span>
        ) : null}
      </div>

      {!list.ok ? <ErrorPanel error={list.error} context="workItems.list" /> : all.length === 0 ? (
        <EmptyList filtered={!!(projectId || riskTier || status)} canCreate={canCreate} clearHref="/work" />
      ) : items.length === 0 ? (
        <p className="rounded-xl border border-dashed border-zinc-200 px-6 py-12 text-center text-body text-zinc-500 dark:border-white/15 dark:text-zinc-400">
          Nothing in <strong className="font-medium text-ink dark:text-zinc-50">{view.label}</strong>. <Link href={link({ view: undefined })}>Show all work items</Link>
        </p>
      ) : layout === 'board' ? (
        <IssueBoard groups={boardGroups} projectName={projectName} {...(createHref ? { createHref } : {})} />
      ) : (
        <IssueList groups={groups} projectName={projectName} {...(createHref ? { createHref } : {})} />
      )}

      {list.ok && (cursor || list.data.nextCursor) ? (
        <footer className="mt-4 flex items-center justify-between text-caption text-zinc-500 dark:text-zinc-400">
          <span>{all.length} loaded{cursor ? ' (later page)' : ''}</span>
          <span className="flex gap-1">
            {cursor ? <Link href={link({})} className="back-link"><ArrowLeft className="size-3.5" aria-hidden />First page</Link> : null}
            {list.data.nextCursor ? <Link href={`/work${withParams(sp, { cursor: list.data.nextCursor })}`} className="back-link">Next page<ArrowRight className="size-3.5" aria-hidden /></Link> : null}
          </span>
        </footer>
      ) : null}
    </>
  );
}

function EmptyList({ filtered, canCreate, clearHref }: { filtered: boolean; canCreate: boolean; clearHref: string }) {
  if (filtered) {
    return (
      <div className="flex flex-col items-center rounded-xl border border-dashed border-zinc-200 px-6 py-12 text-center dark:border-white/15">
        <p className="text-body font-medium">No work items match these filters</p>
        <Link href={clearHref} className="btn-secondary mt-4 !h-7 !text-label">Clear filters</Link>
      </div>
    );
  }
  return (
    <div className="flex flex-col items-center px-6 py-16 text-center">
      <span className="grid size-12 place-items-center rounded-full bg-zinc-100 text-zinc-500 dark:bg-white/[0.08] dark:text-zinc-400"><List className="size-6" aria-hidden /></span>
      <p className="mt-4 text-title-sm font-semibold">No work items yet</p>
      <p className="muted mt-1 max-w-md text-body">A work item is a feature, bug or other change. Agents take it from intake to release, and stop to ask you when something needs a decision.</p>
      {canCreate ? <Link href="/work/new" className="btn mt-5">New work item</Link> : <p className="muted mt-4 text-caption">Your role can view work items but not create them.</p>}
    </div>
  );
}
