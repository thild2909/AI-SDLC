import { GitBranch } from 'lucide-react';
import Link from 'next/link';
import { Suspense } from 'react';
import { Ago, Legend, ProjectFilter, RecordCount, StateGlyph, StepRail } from '@/components/engineering/sdlc';
import { ModuleHeader } from '@/components/module-page';
import { Empty, ErrorPanel, TableWrap } from '@/components/ui';
import { ENGINEERING_STEPS, STATE_TEXT, recordsHref, stepState } from '@/lib/engineering';
import { first, type SearchParams } from '@/lib/params';
import { READINESS_LIMIT, SDLC_SAMPLE, loadReadiness, loadSdlc, type StepReadiness } from '@/lib/server/engineering';
import type { WorkItemRow } from '@/lib/trpc/types';
import { STAGE_LABEL, type WorkStatus } from '@/lib/work';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'SDLC overview' };

type Readiness = Map<string, Map<number, StepReadiness>>;

/** Every work item across the 8 SDLC steps: where it is now and a link to each step's records. */
export default async function SdlcOverview({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const projectId = first((await searchParams).projectId) || undefined;
  const { projects, work, items, counts, projectName, partial } = await loadSdlc(projectId);
  const matrix = { items, projectId, projectName };

  return (
    <>
      <ModuleHeader layer="Engineering" title="SDLC overview" Icon={GitBranch}
        subtitle="One flow from requirement to production and back: each work item moves through the 8 steps, and every step leaves its documents and outputs as records you can open, review and approve."
        actions={projects.ok ? <ProjectFilter projects={projects.data.items} projectId={projectId} action="/engineering" /> : null} />

      <StepRail counts={counts} projectId={projectId} />

      {!work.ok ? <ErrorPanel error={work.error} context="workItems.list" /> : items.length === 0 ? (
        <Empty>No work items yet. Create a request and the agents take it through the 8 steps. <Link href="/request">New request</Link></Empty>
      ) : (
        <section aria-labelledby="h-matrix">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
            <h2 id="h-matrix">Work items by step</h2>
            <Legend />
          </div>
          {/* The table shows at once; record counts (derived per work item on the platform) stream in after. */}
          <Suspense fallback={<Matrix {...matrix} readiness={null} />}>
            <MatrixWithCounts {...matrix} />
          </Suspense>
          <p className="muted mt-3 text-xs">
            Record counts cover the {READINESS_LIMIT} most recently updated work items; open a cell for the others.
            {partial ? ` Showing the ${SDLC_SAMPLE} most recently updated work items.` : ''}
          </p>
        </section>
      )}
    </>
  );
}

interface MatrixProps { items: WorkItemRow[]; projectId?: string | undefined; projectName: Map<string, string> }

async function MatrixWithCounts(p: MatrixProps) {
  return <Matrix {...p} readiness={await loadReadiness(p.items.map((w) => w.workItemId))} />;
}

/** `readiness` null = counts still loading. */
function Matrix({ items, projectId, projectName, readiness }: MatrixProps & { readiness: Readiness | null }) {
  const counted = new Set(items.slice(0, READINESS_LIMIT).map((w) => w.workItemId));
  return (
    <TableWrap label="Work items by SDLC step">
      <table className="w-full min-w-[960px] border-collapse text-sm">
        <caption className="sr-only">Each work item and the state of each SDLC step</caption>
        <thead>
          <tr className="border-b border-line text-left text-xs text-zinc-500 dark:border-line-dark dark:text-zinc-400">
            <th scope="col" className="py-2 pr-4 font-medium">Work item</th>
            {ENGINEERING_STEPS.map((s) => (
              <th key={s.slug} scope="col" className="px-1 py-2 text-center font-medium" title={s.title}>
                <Link href={`/engineering/${s.slug}${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`} className="text-inherit no-underline hover:underline">{s.step}. {s.short}</Link>
              </th>
            ))}
            <th scope="col" className="py-2 pl-3 text-right font-medium">Updated</th>
          </tr>
        </thead>
        <tbody>
          {items.map((w) => (
            <tr key={w.workItemId} className="border-b border-zinc-100 last:border-0 dark:border-zinc-800">
              <td className="max-w-[22rem] py-2.5 pr-4">
                <Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="block truncate font-medium text-inherit no-underline hover:underline" title={w.title}>{w.title}</Link>
                <span className="muted text-xs">{projectId ? null : <>{projectName.get(w.projectId) ?? w.projectId} · </>}{STAGE_LABEL[w.status as WorkStatus] ?? w.status}</span>
              </td>
              {ENGINEERING_STEPS.map((s) => {
                const st = stepState(w.status, s.step);
                const r = readiness?.get(w.workItemId)?.get(s.step);
                const loading = readiness === null && counted.has(w.workItemId) && s.step < 8 && st !== 'pending';
                const label = `${s.title}: ${STATE_TEXT[st]}${r?.total ? `, ${r.ready} of ${r.total} deliverables recorded` : ''}. Open records`;
                return (
                  <td key={s.slug} className="px-1 py-2.5 text-center">
                    {st === 'pending' && !r?.ready ? <span className="inline-grid place-items-center p-1.5"><StateGlyph state={st} /></span> : (
                      <Link href={recordsHref(w.workItemId, s, undefined, w.projectId)} title={label} aria-label={label}
                        className="inline-flex min-h-9 flex-col items-center justify-center gap-0.5 rounded-md px-1.5 py-1 no-underline hover:bg-hover dark:hover:bg-hover-dark">
                        <StateGlyph state={st} />
                        <RecordCount ready={r?.ready} total={r?.total} state={st} loading={loading} />
                      </Link>
                    )}
                  </td>
                );
              })}
              <td className="py-2.5 pl-3 text-right text-xs text-zinc-500 dark:text-zinc-400"><Ago iso={w.updatedAt} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableWrap>
  );
}
