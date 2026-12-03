import { CheckCheck, ChevronLeft, ChevronRight, CircleAlert, FileCheck2, Search } from 'lucide-react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { Ago } from '@/components/engineering/sdlc';
import { shortKey } from '@/components/issues/icons';
import { BackLink, ErrorPanel, PillNav, StatTile } from '@/components/ui';
import { recordsHref, resolveStepState, stepBySlug, type EngineeringStep } from '@/lib/engineering';
import { first, withParams, type SearchParams } from '@/lib/params';
import { SDLC_SAMPLE, loadReadiness, loadSdlc, type Readiness, type StepReadiness } from '@/lib/server/engineering';
import { scopedProjectId } from '@/lib/server/project-scope';
import type { WorkItemRow } from '@/lib/trpc/types';
import { STAGE_LABEL, type WorkStatus } from '@/lib/work';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ step: string }> }) {
  const s = stepBySlug((await params).step);
  return { title: s ? `Completed · ${s.short}` : 'Engineering' };
}

/** Work items whose record counts are read (deliverables.summary, 20 per call): the newest this many. */
const COUNTED = 100;
const PAGE_SIZE = 25;
const SHOWS = ['all', 'complete', 'missing'] as const;
type Show = (typeof SHOWS)[number];

/**
 * Every work item that went through one SDLC step (the step page links here from "Completed this step"): how many
 * of the step's records each one left, filterable (records complete / missing) and searchable, newest first.
 */
export default async function StepCompletedPage({ params, searchParams }: { params: Promise<{ step: string }>; searchParams: Promise<SearchParams> }) {
  const step = stepBySlug((await params).step);
  if (!step || step.step >= 8) notFound();
  const sp = await searchParams;
  const projectId = await scopedProjectId(sp);
  const { work, items, projectName, partial, readiness, facts } = await loadSdlc(projectId);
  const through = items.filter((w) => resolveStepState(w.status, step.step, facts(w.workItemId)) === 'done')
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));

  return (
    <div className="mx-auto max-w-5xl">
      <BackLink href={`/engineering/${step.slug}`} label={step.title} />
      <header className="mb-6">
        <p className="text-caption font-medium text-zinc-500 dark:text-zinc-400">Step {step.step} of 8 · {step.short}</p>
        <h1 className="mt-0.5 text-title-lg font-semibold tracking-tight">Completed this step</h1>
        <p className="mt-1 max-w-[68ch] text-body text-zinc-600 dark:text-zinc-400">
          Work items that went through {step.title.toLowerCase()} and had it approved, newest first. Each one should leave the step&apos;s {step.deliverables.length} records:{' '}
          {step.deliverables.map((d) => d.title).join(', ')}.
        </p>
      </header>
      {!work.ok ? <ErrorPanel error={work.error} context="workItems.list" /> : (
        <Suspense fallback={<Skeleton />}>
          <Body step={step} through={through} known={readiness} sp={sp} projectName={projectName} showProject={!projectId} partial={partial} />
        </Suspense>
      )}
    </div>
  );
}

async function Body({ step, through, known, sp, projectName, showProject, partial }: {
  step: EngineeringStep; through: WorkItemRow[]; known: Readiness; sp: SearchParams; projectName: Map<string, string>; showProject: boolean; partial: boolean;
}) {
  const counted = through.slice(0, COUNTED);
  const more = await loadReadiness(counted.map((w) => w.workItemId).filter((id) => !known.has(id)));
  const rd = (id: string): StepReadiness | undefined => (more.get(id) ?? known.get(id))?.get(step.step);
  const complete = (id: string) => { const r = rd(id); return !!r && r.total - r.notApplicable <= r.ready; };
  const missing = (id: string) => { const r = rd(id); return !!r && r.total - r.notApplicable > r.ready; };
  const nComplete = counted.filter((w) => complete(w.workItemId)).length;
  const nMissing = counted.filter((w) => missing(w.workItemId)).length;

  const show: Show = (SHOWS as readonly string[]).includes(first(sp.show) ?? '') ? first(sp.show) as Show : 'all';
  const q = (first(sp.q) ?? '').trim();
  const ql = q.toLowerCase();
  const rows = through
    .filter((w) => show === 'all' || (show === 'complete' ? complete(w.workItemId) : missing(w.workItemId)))
    .filter((w) => !ql || w.title.toLowerCase().includes(ql) || shortKey(w.workItemId).toLowerCase().includes(ql) || (projectName.get(w.projectId) ?? '').toLowerCase().includes(ql));
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const page = Math.min(pages, Math.max(1, Number(first(sp.page)) || 1));
  const shown = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const base = `/engineering/${step.slug}/completed`;
  const href = (patch: Record<string, string | undefined>) => `${base}${withParams(sp, { page: undefined, ...patch })}`;

  if (!through.length) {
    return <p className="panel px-6 py-12 text-center text-body text-zinc-500 dark:text-zinc-400">No work item has completed this step yet.</p>;
  }

  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-3">
        <StatTile label="Completed" value={through.length} icon={<CheckCheck className="size-4" aria-hidden />} hint={partial ? `of the ${SDLC_SAMPLE} latest work items` : 'approved at this step'} />
        <StatTile label="All records left" value={nComplete} icon={<FileCheck2 className="size-4" aria-hidden />} hint={counted.length < through.length ? `of the ${COUNTED} newest` : 'every applicable record ready'} />
        <StatTile label="Missing records" value={nMissing} icon={<CircleAlert className="size-4" aria-hidden />} hint="passed the step without some records" />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <PillNav label="Filter by records" items={[
          { href: href({ show: undefined }), label: 'All', active: show === 'all', count: through.length },
          { href: href({ show: 'complete' }), label: 'Records complete', active: show === 'complete', count: nComplete },
          { href: href({ show: 'missing' }), label: 'Missing records', active: show === 'missing', count: nMissing },
        ]} />
        <form action={base} className="relative w-full sm:w-72" role="search">
          {show !== 'all' ? <input type="hidden" name="show" value={show} /> : null}
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-zinc-400" aria-hidden />
          <input name="q" defaultValue={q} placeholder="Search title, key or project…" aria-label="Search completed work items" className="!h-8 w-full !pl-8 !text-label" />
        </form>
      </div>

      {shown.length === 0 ? (
        <p className="panel px-6 py-10 text-center text-label text-zinc-500 dark:text-zinc-400">
          Nothing matches.{' '}<Link href={base} className="font-medium">Clear the filters</Link>
        </p>
      ) : (
        <div className="panel overflow-hidden">
          <div className="hidden grid-cols-[minmax(0,1fr)_11rem_7rem] gap-4 border-b border-line bg-zinc-50/70 px-4 py-2 text-caption font-medium text-zinc-500 md:grid dark:border-line-dark dark:bg-white/[0.02] dark:text-zinc-400">
            <span>Work item</span><span>Records</span><span className="text-right">Completed</span>
          </div>
          <ul className="divide-y divide-line dark:divide-line-dark">
            {shown.map((w) => (
              <Row key={w.workItemId} w={w} step={step} r={rd(w.workItemId)} counted={counted.includes(w)}
                project={showProject ? projectName.get(w.projectId) ?? w.projectId : undefined} />
            ))}
          </ul>
        </div>
      )}

      {pages > 1 ? (
        <nav aria-label="Pages" className="flex items-center justify-between text-label text-zinc-500 dark:text-zinc-400">
          <span className="tabular-nums">{(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, rows.length)} of {rows.length}</span>
          <span className="flex gap-1.5">
            {page > 1 ? <Link href={`${base}${withParams(sp, { page: String(page - 1) })}`} className="btn-secondary !h-8"><ChevronLeft className="size-4" aria-hidden />Previous</Link> : null}
            {page < pages ? <Link href={`${base}${withParams(sp, { page: String(page + 1) })}`} className="btn-secondary !h-8">Next<ChevronRight className="size-4" aria-hidden /></Link> : null}
          </span>
        </nav>
      ) : null}
      {through.length > COUNTED ? <p className="text-caption text-zinc-500 dark:text-zinc-400">Record counts cover the {COUNTED} newest; older rows show “—”.</p> : null}
    </div>
  );
}

function Row({ w, step, r, counted, project }: { w: WorkItemRow; step: EngineeringStep; r: StepReadiness | undefined; counted: boolean; project: string | undefined }) {
  const applicable = r ? r.total - r.notApplicable : 0;
  const pct = r && applicable > 0 ? Math.round((r.ready / applicable) * 100) : 0;
  const full = !!r && applicable > 0 && r.ready >= applicable;
  return (
    <li className="group relative grid gap-x-4 gap-y-2 px-4 py-3 transition-colors hover:bg-hover/50 md:grid-cols-[minmax(0,1fr)_11rem_7rem] md:items-center dark:hover:bg-hover-dark/50">
      <div className="min-w-0">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 font-mono text-caption text-zinc-500 dark:text-zinc-400">{shortKey(w.workItemId)}</span>
          <Link href={`/work/${encodeURIComponent(w.workItemId)}`} title={w.title}
            className="min-w-0 truncate text-body font-medium text-ink no-underline after:absolute after:inset-0 hover:no-underline dark:text-zinc-100">{w.title}</Link>
        </div>
        <p className="mt-0.5 truncate text-caption text-zinc-500 dark:text-zinc-400">{project ? <>{project} · </> : null}{STAGE_LABEL[w.status as WorkStatus] ?? w.status}</p>
      </div>

      <Link href={recordsHref(w.workItemId, step)} className="relative z-10 flex items-center gap-2.5 no-underline hover:no-underline" title="Open this work item's records of the step">
        {!r ? <span className="text-caption text-zinc-400">{counted ? 'No records' : '—'}</span> : applicable <= 0 ? <span className="text-caption text-zinc-400">Not applicable</span> : (
          <>
            <span className="h-1.5 w-20 overflow-hidden rounded-full bg-zinc-100 dark:bg-white/10" aria-hidden>
              <span className={`block h-full rounded-full ${full ? 'bg-emerald-500' : 'bg-amber-500'}`} style={{ width: `${Math.max(pct, r.ready ? 8 : 0)}%` }} />
            </span>
            <span className={`text-caption font-medium tabular-nums ${full ? 'text-emerald-700 dark:text-emerald-400' : 'text-amber-700 dark:text-amber-400'}`}>{r.ready}/{applicable}</span>
            {!full ? <span className="sr-only">missing records</span> : null}
          </>
        )}
      </Link>

      <span className="text-caption text-zinc-500 md:text-right dark:text-zinc-400"><Ago iso={w.updatedAt} /></span>
    </li>
  );
}

function Skeleton() {
  return (
    <div className="space-y-5" aria-busy="true">
      <span className="sr-only">Loading…</span>
      <div className="grid gap-3 sm:grid-cols-3">{[0, 1, 2].map((i) => <div key={i} className="panel h-[86px] animate-pulse" />)}</div>
      <div className="panel h-80 animate-pulse" />
    </div>
  );
}
