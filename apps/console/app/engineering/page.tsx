import { GitBranch } from 'lucide-react';
import Link from 'next/link';
import { Suspense } from 'react';
import { Ago, Legend, ProjectFilter, RecordCount, StateGlyph, StepRail } from '@/components/engineering/sdlc';
import { ModuleHeader } from '@/components/module-page';
import { ErrorPanel } from '@/components/ui';
import { StatusIcon, shortKey } from '@/components/issues/icons';
import { ENGINEERING_STEPS, STATE_TEXT, recordsHref, resolveStepState, type StepFacts } from '@/lib/engineering';
import { first, type SearchParams } from '@/lib/params';
import { READINESS_LIMIT, SDLC_SAMPLE, loadReadiness, loadSdlc, type Readiness } from '@/lib/server/engineering';
import type { WorkItemRow } from '@/lib/trpc/types';
import { STAGE_LABEL, type WorkStatus } from '@/lib/work';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Overview' };


/** Every work item across the 8 SDLC steps: where it is now and a link to each step's records. */
export default async function SdlcOverview({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const projectId = first((await searchParams).projectId) || undefined;
  const { projects, work, items, counts, projectName, partial, readiness, facts } = await loadSdlc(projectId);
  const matrix = { items, projectId, projectName, facts, active: readiness };

  return (
    <>
      <ModuleHeader layer="Engineering" title="Overview" Icon={GitBranch}
        subtitle="One flow from requirement to production and back: each work item moves through the 8 steps, and every step leaves its documents and outputs as records you can open, review and approve."
        actions={projects.ok ? <ProjectFilter projects={projects.data.items} projectId={projectId} action="/engineering" /> : null} />

      <StepRail counts={counts} projectId={projectId} />

      {!work.ok ? <ErrorPanel error={work.error} context="workItems.list" /> : items.length === 0 ? (
        <div className="flex flex-col items-center rounded-xl border border-dashed border-line px-6 py-14 text-center dark:border-line-dark">
          <p className="text-title-sm font-semibold">No work items yet</p>
          <p className="mt-1 max-w-md text-body text-zinc-500 dark:text-zinc-400">Create a request and the agents take it through the 8 steps, leaving their documents at each one.</p>
          <Link href="/request" className="btn mt-5">New request</Link>
        </div>
      ) : (
        <section aria-labelledby="h-matrix" className="panel overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line px-4 py-3 dark:border-line-dark">
            <h2 id="h-matrix" className="text-body font-semibold">Work items by step <span className="font-normal text-zinc-500 tabular-nums dark:text-zinc-400">{items.length}</span></h2>
            <Legend />
          </div>
          {/* The table shows at once; record counts (derived per work item on the platform) stream in after. */}
          <Suspense fallback={<Matrix {...matrix} readiness={null} />}>
            <MatrixWithCounts {...matrix} />
          </Suspense>
          <p className="border-t border-line px-4 py-2.5 text-caption text-zinc-500 dark:border-line-dark dark:text-zinc-400">
            Record counts cover the active work items and the {READINESS_LIMIT} most recently finished ones; open a cell for the others.
            {partial ? ` Showing the ${SDLC_SAMPLE} most recently updated work items.` : ''}
          </p>
        </section>
      )}
    </>
  );
}

interface MatrixProps { items: WorkItemRow[]; projectId?: string | undefined; projectName: Map<string, string>; facts: (wi: string) => StepFacts; active: Readiness }

async function MatrixWithCounts(p: MatrixProps) {
  // active work items were read with the page; the most recent finished ones get their counts here
  const more = await loadReadiness(p.items.filter((w) => !p.active.has(w.workItemId)).slice(0, READINESS_LIMIT).map((w) => w.workItemId));
  return <Matrix {...p} readiness={new Map([...p.active, ...more])} />;
}

/** `readiness` null = counts still loading. */
function Matrix({ items, projectId, projectName, facts, active, readiness }: MatrixProps & { readiness: Readiness | null }) {
  const counted = new Set(items.filter((w) => !active.has(w.workItemId)).slice(0, READINESS_LIMIT).map((w) => w.workItemId));
  return (
    <div className="overflow-x-auto" role="region" aria-label="Work items by SDLC step" tabIndex={0}>
      <table className="w-full min-w-[980px] border-collapse text-label">
        <caption className="sr-only">Each work item and the state of each SDLC step</caption>
        <thead>
          <tr className="border-b border-line bg-zinc-50/70 text-left text-caption text-zinc-500 dark:border-line-dark dark:bg-white/[0.02] dark:text-zinc-400">
            <th scope="col" className="sticky left-0 z-10 bg-zinc-50 py-2 pr-4 pl-4 font-medium dark:bg-[oklch(0.2_0.006_286)]">Work item</th>
            {ENGINEERING_STEPS.map((s) => (
              <th key={s.slug} scope="col" className="px-1 py-2 text-center font-medium" title={s.title}>
                <Link href={`/engineering/${s.slug}${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`} className="inline-flex flex-col items-center rounded-md px-1.5 py-0.5 text-inherit no-underline transition-colors hover:bg-hover hover:text-ink hover:no-underline dark:hover:bg-hover-dark dark:hover:text-zinc-50"><span className="tabular-nums text-zinc-400">{s.step}</span><span className="whitespace-nowrap">{s.short}</span></Link>
              </th>
            ))}
            <th scope="col" className="py-2 pr-4 pl-3 text-right font-medium">Updated</th>
          </tr>
        </thead>
        <tbody>
          {items.map((w) => (
            <tr key={w.workItemId} className="group border-b border-line/70 last:border-0 hover:bg-hover/50 dark:border-line-dark/70 dark:hover:bg-hover-dark/50">
              <td className="sticky left-0 z-10 max-w-[28rem] bg-canvas py-2 pr-4 pl-4 group-hover:bg-[oklch(0.983_0.0005_286)] dark:bg-canvas-dark dark:group-hover:bg-[oklch(0.242_0.006_286)]">
                <span className="flex min-w-0 items-center gap-2">
                  <StatusIcon status={w.status} className="size-3.5" />
                  <span className="shrink-0 text-caption tabular-nums text-zinc-500 dark:text-zinc-400">{shortKey(w.workItemId)}</span>
                  <Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="min-w-0 truncate font-medium text-ink no-underline hover:underline dark:text-zinc-100" title={w.title}>{w.title}</Link>
                </span>
                <span className="mt-0.5 block truncate pl-[22px] text-caption text-zinc-500 dark:text-zinc-400">{projectId ? null : <>{projectName.get(w.projectId) ?? w.projectId} · </>}{STAGE_LABEL[w.status as WorkStatus] ?? w.status}</span>
              </td>
              {ENGINEERING_STEPS.map((s) => {
                const st = resolveStepState(w.status, s.step, facts(w.workItemId));
                const r = (readiness ?? active).get(w.workItemId)?.get(s.step);
                const loading = readiness === null && counted.has(w.workItemId) && s.step < 8 && st !== 'pending';
                const applicable = r ? r.total - r.notApplicable : 0;
                const label = `${s.title}: ${STATE_TEXT[st]}${r?.total ? (applicable ? `, ${r.ready} of ${applicable} deliverables recorded` : ', not applicable to this work item') : ''}. Open records`;
                return (
                  <td key={s.slug} className="px-1 py-1.5 text-center">
                    {st === 'pending' && !r?.ready ? <span className="inline-grid place-items-center p-1.5"><StateGlyph state={st} /></span> : (
                      <Link href={recordsHref(w.workItemId, s, undefined, w.projectId)} title={label} aria-label={label}
                        className="inline-flex min-h-9 min-w-10 flex-col items-center justify-center gap-0.5 rounded-md px-1.5 py-1 no-underline transition-colors hover:bg-zinc-200/60 hover:no-underline dark:hover:bg-white/10">
                        <StateGlyph state={st} />
                        <RecordCount ready={r?.ready} total={r?.total} notApplicable={r?.notApplicable} state={st} loading={loading} />
                      </Link>
                    )}
                  </td>
                );
              })}
              <td className="py-2 pr-4 pl-3 text-right text-caption text-zinc-500 dark:text-zinc-400"><Ago iso={w.updatedAt} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
