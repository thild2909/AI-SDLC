import { ArrowLeft, ArrowRight, Bug, FlaskConical, PackagePlus, Repeat2, Siren, Wrench, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { ErrorPanel } from '@/components/ui';
import { WorkListFilters } from '@/components/work/list-filters';
import { PipelineRail } from '@/components/work/pipeline-rail';
import { StageTrack } from '@/components/work/stage-track';
import { canOnAnyProject } from '@/lib/permissions';
import { settle } from '@/lib/errors';
import { formatDateTime, formatRelative, humanize } from '@/lib/format';
import { first, firstOf, withParams, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';
import { STAGE_LABEL, UNCLEAR_AMBIGUITY, WORK_STATUSES, notableRisk, pipelineCounts, type WorkStatus } from '@/lib/work';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Work items' };

const TIERS = ['T0', 'T1', 'T2', 'T3', 'T4'] as const;
const PAGE = 50;
/** Items sampled for the stage counts (platform page cap). */
const COUNT_SAMPLE = 200;

const KIND_ICON: Record<string, LucideIcon> = { feature: PackagePlus, bug: Bug, refactor: Repeat2, chore: Wrench, spike: FlaskConical, incident: Siren };

const RISK_TEXT: Record<string, string> = {
  T2: 'text-amber-700 dark:text-amber-400', T3: 'text-red-700 dark:text-red-400', T4: 'font-semibold text-red-700 dark:text-red-400',
};

export default async function WorkItems({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const projectId = first(sp.projectId);
  const status = firstOf(sp.status, WORK_STATUSES);
  const riskTier = firstOf(sp.riskTier, TIERS);
  const cursor = first(sp.cursor);
  const client = await api();
  // only stories run the delivery lifecycle: epics / features live in the backlog (/backlog)
  const scope = { ...(projectId ? { projectId } : {}), ...(riskTier ? { riskTier } : {}), level: 'story' as const };
  const [list, sample, projects, session] = await Promise.all([
    settle(client.workItems.list.query({ ...scope, ...(status ? { status } : {}), ...(cursor ? { cursor } : {}), limit: PAGE })),
    // Stage counts: same project / risk scope, every status.
    settle(client.workItems.list.query({ ...scope, limit: COUNT_SAMPLE })),
    settle(client.projects.list.query()),
    getSession(),
  ]);
  const projectItems = projects.ok ? projects.data.items.map((p) => ({ projectId: p.projectId, name: p.name })) : [];
  const projectName = new Map(projectItems.map((p) => [p.projectId, p.name]));
  const counts = sample.ok ? pipelineCounts(sample.data.items, !!sample.data.nextCursor) : null;
  const hrefFor = (s: WorkStatus | undefined) => `/work${withParams(sp, { status: s, cursor: undefined })}`;
  const canCreate = canOnAnyProject(session, 'work.write');

  return (
    <>
      <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1>Work items</h1>
          {counts ? (
            <p className="muted mt-1 text-sm">
              {counts.inFlight} in flight{projectId ? ` in ${projectName.get(projectId) ?? projectId}` : ''}.
              {counts.waitingOnPeople > 0 ? <> {counts.waitingOnPeople} waiting on a person: answer or approve them in the <Link href="/inbox">inbox</Link>.</> : ' Nothing is waiting on a person.'}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link href={`/backlog${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`} className="btn-secondary">Backlog</Link>
          {canCreate ? <Link href={`/work/new${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`} className="btn">New work item</Link> : null}
        </div>
      </header>

      {counts ? <PipelineRail counts={counts} active={status} hrefFor={hrefFor} /> : null}

      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <WorkListFilters projects={projectItems} projectId={projectId} riskTier={riskTier} status={status} />
      </div>

      {!list.ok ? <ErrorPanel error={list.error} context="workItems.list" /> : list.data.items.length === 0 ? (
        <EmptyList status={status} filtered={!!(projectId || riskTier)} canCreate={canCreate} clearHref={hrefFor(undefined)} />
      ) : (
        <>
          <div className="-mx-4 overflow-x-auto px-4" role="region" aria-label="Work items" tabIndex={0}>
            <table className="w-full min-w-[760px] border-collapse text-sm">
              <caption className="sr-only">Work items{status ? ` in ${STAGE_LABEL[status]}` : ''}</caption>
              <colgroup><col /><col className="w-52" /><col className="w-20" /><col className="w-40" /><col className="w-28" /></colgroup>
              <thead>
                <tr className="border-b border-line text-left text-xs text-zinc-500 dark:border-line-dark dark:text-zinc-400">
                  <th scope="col" className="py-2 pr-4 font-medium">Work item</th>
                  <th scope="col" className="py-2 pr-4 font-medium">Stage</th>
                  <th scope="col" className="py-2 pr-4 font-medium">Risk</th>
                  <th scope="col" className="py-2 pr-4 font-medium">Project</th>
                  <th scope="col" className="py-2 text-right font-medium">Updated</th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((w) => {
                  const Icon = KIND_ICON[w.kind] ?? PackagePlus;
                  const href = `/work/${encodeURIComponent(w.workItemId)}`;
                  const unclear = w.ambiguityScore !== null && w.ambiguityScore >= UNCLEAR_AMBIGUITY && ['intake', 'discovery', 'clarifying'].includes(w.status);
                  return (
                    <tr key={w.workItemId} className="group border-b border-zinc-100 align-top last:border-0 dark:border-zinc-800">
                      <td className="py-3.5 pr-4">
                        <div className="flex min-w-0 gap-3">
                          <Icon className="mt-0.5 size-4 shrink-0 text-zinc-400 dark:text-zinc-500" strokeWidth={1.75} aria-label={humanize(w.kind)} role="img" />
                          <div className="min-w-0">
                            <Link href={href} className="text-[15px] font-medium text-ink no-underline group-hover:underline dark:text-zinc-100" title={w.workItemId}>{w.title}</Link>
                            {w.description ? <p className="muted mt-0.5 line-clamp-1 max-w-[70ch]">{w.description}</p> : null}
                            {unclear ? <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">Request is still unclear (ambiguity {w.ambiguityScore!.toFixed(2)})</p> : null}
                          </div>
                        </div>
                      </td>
                      <td className="py-3.5 pr-4"><StageTrack status={w.status} /></td>
                      <td className="py-3.5 pr-4 tabular-nums" title={`Risk tier decided by ${w.riskDecidedBy}; autonomy ${w.autonomy}`}>
                        {notableRisk(w.riskTier) ? <span className={RISK_TEXT[w.riskTier]}>{w.riskTier}</span> : <span className="text-zinc-400 dark:text-zinc-500">{w.riskTier}</span>}
                        <span className="block text-xs text-zinc-400 dark:text-zinc-500">{w.autonomy}</span>
                      </td>
                      <td className="truncate py-3.5 pr-4 text-zinc-600 dark:text-zinc-400">
                        {projectId ? (projectName.get(w.projectId) ?? w.projectId) : (
                          <Link href={`/work${withParams(sp, { projectId: w.projectId, cursor: undefined })}`} title="Show only this project" className="text-inherit no-underline hover:underline">{projectName.get(w.projectId) ?? w.projectId}</Link>
                        )}
                      </td>
                      <td className="py-3.5 text-right whitespace-nowrap text-zinc-500 dark:text-zinc-400">
                        <time dateTime={w.updatedAt} title={formatDateTime(w.updatedAt)}>{formatRelative(w.updatedAt)}</time>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <footer className="muted mt-4 flex items-center justify-between text-sm">
            <span>{list.data.items.length} shown{cursor ? ' (later page)' : ''}</span>
            <span className="flex gap-1">
              {cursor ? <Link href={`/work${withParams(sp, { cursor: undefined })}`} className="back-link"><ArrowLeft className="size-4" aria-hidden />First page</Link> : null}
              {list.data.nextCursor ? <Link href={`/work${withParams(sp, { cursor: list.data.nextCursor })}`} className="back-link">Next {PAGE}<ArrowRight className="size-4" aria-hidden /></Link> : null}
            </span>
          </footer>
        </>
      )}
    </>
  );
}

function EmptyList({ status, filtered, canCreate, clearHref }: { status: WorkStatus | undefined; filtered: boolean; canCreate: boolean; clearHref: string }) {
  if (status || filtered) {
    return (
      <div className="rounded-xl border border-dashed border-line px-6 py-10 text-center text-sm dark:border-line-dark">
        <p>No work items {status ? <>in <strong className="font-medium">{STAGE_LABEL[status]}</strong></> : 'match these filters'}.</p>
        {status ? <p className="mt-2"><Link href={clearHref}>Show every stage</Link></p> : null}
      </div>
    );
  }
  return (
    <div className="rounded-xl border border-dashed border-line px-6 py-12 text-center dark:border-line-dark">
      <p className="text-[15px] font-medium">No work items yet</p>
      <p className="muted mx-auto mt-1 max-w-md text-sm">A work item is a feature, bug or other change. Agents take it from intake to release, and stop to ask you when something needs a decision.</p>
      {canCreate ? <Link href="/work/new" className="btn mt-5">Create the first work item</Link> : <p className="muted mt-4 text-sm">Your role can view work items but not create them.</p>}
    </div>
  );
}
