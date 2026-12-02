import { ArrowLeft, ArrowRight, GitBranch } from 'lucide-react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { Ago, ProjectFilter, RecordCount, StateGlyph, StepRail, Workflow } from '@/components/engineering/sdlc';
import { ModuleHeader } from '@/components/module-page';
import { Badge, Empty, ErrorPanel, StatTile, Time } from '@/components/ui';
import { ENGINEERING_STEPS, STATE_TEXT, recordsHref, stepBySlug, stepState, type EngineeringStep } from '@/lib/engineering';
import { settle } from '@/lib/errors';
import { incidentTone, severityTone } from '@/lib/monitoring';
import { first, type SearchParams } from '@/lib/params';
import { READINESS_LIMIT, SDLC_SAMPLE, loadReadiness, loadSdlc, type StepReadiness } from '@/lib/server/engineering';
import { monitoringApi } from '@/lib/server/monitoring';
import type { WorkItemRow } from '@/lib/trpc/types';
import { STAGE_LABEL, type WorkStatus } from '@/lib/work';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ step: string }> }) {
  const s = stepBySlug((await params).step);
  return { title: s ? `${s.step}. ${s.title}` : 'Engineering' };
}

/** One SDLC step: its workflow and gate, the deliverables it must leave, and every work item in / through it. */
export default async function EngineeringStepPage({ params, searchParams }: { params: Promise<{ step: string }>; searchParams: Promise<SearchParams> }) {
  const step = stepBySlug((await params).step);
  if (!step) notFound();
  const projectId = first((await searchParams).projectId) || undefined;
  const { projects, work, items, counts, projectName, partial } = await loadSdlc(projectId);
  const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  const prev = ENGINEERING_STEPS.find((s) => s.step === step.step - 1);
  const next = ENGINEERING_STEPS.find((s) => s.step === step.step + 1) ?? ENGINEERING_STEPS[0]; // 8 → 1: the loop

  const now = items.filter((w) => { const s = stepState(w.status, step.step); return s === 'current' || s === 'waiting'; });
  const through = items.filter((w) => stepState(w.status, step.step) === 'done');
  // cancelled / rejected are 'stopped' too, but only a rollback belongs to step 7
  const stopped = step.step === 7 ? items.filter((w) => w.status === 'rolled_back') : [];
  const lists = { step, now, through, stopped, projectName, showProject: !projectId };

  return (
    <>
      <ModuleHeader layer={`Engineering · Step ${step.step} of 8`} title={step.title} Icon={GitBranch}
        subtitle={`${step.objective} Reviewed and approved by: ${step.approver}.`}
        actions={projects.ok ? <ProjectFilter projects={projects.data.items} projectId={projectId} action={`/engineering/${step.slug}`} /> : null} />

      <StepRail counts={counts} active={step.step} projectId={projectId} />

      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 space-y-10">
          {step.step === 8 ? (
            <Suspense fallback={<p className="muted text-sm">Loading the monitoring dashboard…</p>}>
              <MonitoringBlock projectId={projectId} projectName={projectName} />
            </Suspense>
          ) : null}

          {!work.ok ? <ErrorPanel error={work.error} context="workItems.list" /> : (
            <>
              {/* Lists show at once; record counts (derived per work item on the platform) stream in after. */}
              {step.step < 8 ? (
                <Suspense fallback={<Lists {...lists} readiness={null} />}><ListsWithCounts {...lists} /></Suspense>
              ) : <Lists {...lists} readiness={new Map()} />}
              {partial ? <p className="muted text-xs">Counts cover the {SDLC_SAMPLE} most recently updated work items.</p> : null}
            </>
          )}
        </div>

        <aside className="space-y-8 text-sm">
          <section aria-labelledby="h-tools">
            <h2 id="h-tools" className="mb-3 text-base font-semibold">Manage</h2>
            <ul className="space-y-1.5">
              {step.tools.map((t) => <li key={t.href}><Link href={t.href} className="inline-flex items-center gap-1.5">{t.label}<ArrowRight className="size-3.5" aria-hidden /></Link></li>)}
            </ul>
          </section>
          <section aria-labelledby="h-deliv">
            <h2 id="h-deliv" className="mb-3 text-base font-semibold">Deliverables</h2>
            <ul className="space-y-1.5">
              {step.deliverables.map((d) => <li key={d.kind} className="flex gap-2"><span className="text-zinc-400" aria-hidden>▪</span>{d.title}</li>)}
            </ul>
            <p className="muted mt-2 text-xs">{step.step === 8 ? 'Kept in Monitoring: incidents, their root cause analysis, and the bug work items filed from them.' : 'Recorded per work item, versioned, with draft → in review → approved status. Open them from a work item on the left.'}</p>
          </section>
          <section aria-labelledby="h-flow">
            <h2 id="h-flow" className="mb-3 text-base font-semibold">Workflow</h2>
            <Workflow steps={step.workflow} />
          </section>
          <nav aria-label="Previous and next step" className="flex flex-col gap-2">
            {prev ? <Link href={`/engineering/${prev.slug}${q}`} className="inline-flex items-center gap-1.5"><ArrowLeft className="size-4" aria-hidden />Step {prev.step}: {prev.title}</Link> : null}
            {next ? <Link href={`/engineering/${next.slug}${q}`} className="inline-flex items-center gap-1.5">{step.step === 8 ? 'Back to ' : ''}Step {next.step}: {next.title}<ArrowRight className="size-4" aria-hidden /></Link> : null}
            <Link href={`/engineering${q}`} className="muted">SDLC overview</Link>
          </nav>
        </aside>
      </div>
    </>
  );
}

type Readiness = Map<string, Map<number, StepReadiness>>;
interface ListsProps { step: EngineeringStep; now: WorkItemRow[]; through: WorkItemRow[]; stopped: WorkItemRow[]; projectName: Map<string, string>; showProject: boolean }

async function ListsWithCounts(p: ListsProps) {
  return <Lists {...p} readiness={await loadReadiness([...p.now, ...p.stopped, ...p.through].map((w) => w.workItemId))} />;
}

/** `readiness` null = counts still loading (only the first READINESS_LIMIT items get counts). */
function Lists({ step, now, through, stopped, projectName, showProject, readiness }: ListsProps & { readiness: Readiness | null }) {
  const counted = new Set([...now, ...stopped, ...through].slice(0, READINESS_LIMIT).map((w) => w.workItemId));
  const common = { step, projectName, showProject, readiness, counted };
  return (
    <>
      <WorkList id="now" title={step.step === 8 ? 'Released, under monitoring' : 'At this step now'} items={now} {...common}
        empty={step.step === 8 ? 'Nothing released yet.' : 'No work item is at this step right now.'} />
      {stopped.length ? <WorkList id="stopped" title="Rolled back" items={stopped} {...common} /> : null}
      {step.step < 8 ? (
        <WorkList id="through" title="Completed this step" items={through.slice(0, 25)} {...common}
          empty="No work item has completed this step yet." note={through.length > 25 ? `25 most recent of ${through.length}.` : null} />
      ) : null}
    </>
  );
}

function WorkList({ id, step, title, items, projectName, showProject, empty, note, readiness, counted }: {
  id: string; step: EngineeringStep; title: string; items: WorkItemRow[]; projectName: Map<string, string>; showProject: boolean; empty?: string; note?: string | null;
  readiness: Readiness | null; counted: Set<string>;
}) {
  const rd = (wi: string) => readiness?.get(wi)?.get(step.step);
  return (
    <section aria-labelledby={`h-${id}`}>
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3">
        <h2 id={`h-${id}`} className="text-lg font-semibold">{title} <span className="muted text-sm font-normal tabular-nums">{items.length}</span></h2>
        {note ? <p className="muted text-sm">{note}</p> : null}
      </div>
      {items.length === 0 ? <p className="muted text-sm">{empty}</p> : (
        <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
          {items.map((w) => {
            const st = stepState(w.status, step.step);
            return (
              <li key={w.workItemId} className="py-3">
                <div className="flex items-start gap-3">
                  <span className="mt-0.5"><StateGlyph state={st} /></span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-2">
                      <Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="font-medium text-inherit no-underline hover:underline">{w.title}</Link>
                      <span className="muted text-xs">{showProject ? <>{projectName.get(w.projectId) ?? w.projectId} · </> : null}{STAGE_LABEL[w.status as WorkStatus] ?? w.status}{st === 'waiting' ? ` · ${STATE_TEXT.waiting}` : ''}</span>
                      {step.step < 8 ? <RecordCount ready={rd(w.workItemId)?.ready} total={rd(w.workItemId)?.total} state={st} long loading={readiness === null && counted.has(w.workItemId)} /> : null}
                    </div>
                    {step.step < 8 ? (
                      <ul className="mt-2 flex flex-wrap gap-1.5" aria-label="Deliverables">
                        {step.deliverables.map((d) => (
                          <li key={d.kind}><Link href={recordsHref(w.workItemId, step, d.kind)} className="chip !py-0.5 !text-xs no-underline">{d.title}</Link></li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                  <span className="shrink-0 text-xs text-zinc-500 dark:text-zinc-400"><Ago iso={w.updatedAt} /></span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** Step 8 outputs: the monitoring dashboard figures, incident reports with their RCA, and the bugs filed back into the backlog. */
async function MonitoringBlock({ projectId, projectName }: { projectId?: string | undefined; projectName: Map<string, string> }) {
  const [summary, incidents] = await Promise.all([
    settle(monitoringApi.summary(projectId)),
    settle(monitoringApi.incidents({ projectId, limit: '10' })),
  ]);
  return (
    <section aria-labelledby="h-mon" className="space-y-5">
      <h2 id="h-mon" className="text-lg font-semibold">Monitoring dashboard</h2>
      {summary.ok ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <StatTile label="Active incidents" value={summary.data.active} />
          <StatTile label="Environments monitored" value={`${summary.data.environments.filter((e) => e.monitored).length}/${summary.data.environments.length}`} />
          <StatTile label="Bugs filed (improvement backlog)" value={summary.data.bugsFiled} />
          <StatTile label="MTTR (30 days)" value={summary.data.mttrMinutes === null ? '-' : `${summary.data.mttrMinutes} min`} />
        </div>
      ) : <ErrorPanel error={summary.error} context="monitoring.summary" />}
      <div>
        <h3 className="mb-2 text-base font-semibold">Incident reports & root cause analysis</h3>
        {!incidents.ok ? <ErrorPanel error={incidents.error} context="monitoring.incidents" /> : incidents.data.items.length === 0 ? <Empty>No incidents recorded.</Empty> : (
          <ul className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {incidents.data.items.map((i) => (
              <li key={i.incidentId} className="flex flex-wrap items-start gap-x-3 gap-y-1 py-3">
                <Badge value={i.severity} tone={severityTone(i.severity)} />
                <div className="min-w-0 flex-1">
                  <Link href={`/monitoring/${encodeURIComponent(i.incidentId)}`} className="font-medium text-inherit no-underline hover:underline">{i.title}</Link>
                  <p className="muted text-xs">
                    {projectName.get(i.projectId) ?? i.projectId}
                    {i.rca ? <> · RCA: {i.rca.suspectedCause}</> : i.aiRca ? <> · RCA: {i.aiRca.summary}</> : ' · RCA pending'}
                  </p>
                  {i.bugWorkItemId ? <p className="text-xs">Bug filed: <Link href={`/work/${encodeURIComponent(i.bugWorkItemId)}`}>{i.bugWorkItemId}</Link> (back to step 1)</p> : null}
                </div>
                <Badge value={i.status} tone={incidentTone(i.status)} />
                <span className="text-xs text-zinc-500"><Time iso={i.lastSeenAt} /></span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-2 text-sm"><Link href={`/monitoring${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`}>All incidents in Monitoring</Link></p>
      </div>
    </section>
  );
}
