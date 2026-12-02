import { ArrowLeft, ArrowRight, FileText } from 'lucide-react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import { Ago, ProjectFilter, RecordCount, STEP_AGENT, StateGlyph, StepNav, StepRail, Workflow } from '@/components/engineering/sdlc';
import { AgentAvatar, HolderBadge } from '@/components/issues/agent';
import { RiskIcon, shortKey } from '@/components/issues/icons';
import { Badge, ErrorPanel, StatTile, Time } from '@/components/ui';
import { ENGINEERING_STEPS, STATE_TEXT, recordsHref, resolveStepState, stepBySlug, type EngineeringStep, type StepFacts } from '@/lib/engineering';
import { settle } from '@/lib/errors';
import { incidentTone, severityTone } from '@/lib/monitoring';
import { first, type SearchParams } from '@/lib/params';
import { READINESS_LIMIT, SDLC_SAMPLE, loadReadiness, loadSdlc, type Readiness } from '@/lib/server/engineering';
import { monitoringApi } from '@/lib/server/monitoring';
import type { WorkItemRow } from '@/lib/trpc/types';
import { STAGE_LABEL, type WorkStatus } from '@/lib/work';

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: { params: Promise<{ step: string }> }) {
  const s = stepBySlug((await params).step);
  return { title: s ? s.title : 'Engineering' };
}

/** One SDLC step: its workflow and gate, the deliverables it must leave, and every work item in / through it. */
export default async function EngineeringStepPage({ params, searchParams }: { params: Promise<{ step: string }>; searchParams: Promise<SearchParams> }) {
  const step = stepBySlug((await params).step);
  if (!step) notFound();
  const projectId = first((await searchParams).projectId) || undefined;
  const { projects, work, items, counts, projectName, partial, readiness, facts } = await loadSdlc(projectId);
  const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  const prev = ENGINEERING_STEPS.find((s) => s.step === step.step - 1);
  const next = ENGINEERING_STEPS.find((s) => s.step === step.step + 1) ?? ENGINEERING_STEPS[0]; // 8 → 1: the loop

  const stateOf = (w: WorkItemRow) => resolveStepState(w.status, step.step, facts(w.workItemId));
  const now = items.filter((w) => { const s = stateOf(w); return s === 'current' || s === 'waiting'; });
  const through = items.filter((w) => stateOf(w) === 'done');
  // cancelled / rejected are 'stopped' too, but only a rollback belongs to step 7
  const stopped = step.step === 7 ? items.filter((w) => w.status === 'rolled_back') : [];
  const lists = { step, now, through, stopped, projectName, showProject: !projectId, facts, active: readiness };

  const agent = STEP_AGENT[step.step];
  return (
    <>
      <StepRail counts={counts} active={step.step} projectId={projectId} className="lg:hidden" />

      <div className="grid gap-6 lg:grid-cols-[208px_minmax(0,1fr)] xl:gap-8">
        <div className="hidden lg:block"><StepNav counts={counts} active={step.step} projectId={projectId} /></div>

        <div className="min-w-0">
          {/* ── Step header ── */}
          <header className="mb-5 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
            <div className="min-w-0">
              <p className="text-caption font-medium text-zinc-500 dark:text-zinc-400">Step {step.step} of 8</p>
              <h1 className="mt-0.5 text-title-lg font-semibold tracking-tight">{step.title}</h1>
              <p className="mt-1 max-w-[68ch] text-body text-zinc-600 dark:text-zinc-400">{step.objective}</p>
              <p className="mt-2.5 flex flex-wrap items-center gap-1.5 text-label">
                {agent ? <span className="inline-flex h-6 items-center gap-1.5 rounded-md border border-line bg-canvas px-1.5 dark:border-line-dark dark:bg-canvas-dark"><AgentAvatar role={agent.role} size="xs" />{agent.label} Agent</span> : null}
                <span className="text-faint dark:text-faint-dark" aria-hidden>→</span>
                <span className="inline-flex h-6 items-center gap-1.5 rounded-md border border-orange-500/25 bg-orange-500/[0.06] px-1.5 text-orange-800 dark:text-orange-200" title="Reviews and approves the step's output"><AgentAvatar person size="xs" />Approved by {step.approver}</span>
              </p>
            </div>
            {projects.ok ? <ProjectFilter projects={projects.data.items} projectId={projectId} action={`/engineering/${step.slug}`} /> : null}
          </header>

          <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_300px]">
            <div className="min-w-0 space-y-6">
              {step.step === 8 ? (
                <Suspense fallback={<p className="muted text-body">Loading the monitoring dashboard…</p>}>
                  <MonitoringBlock projectId={projectId} projectName={projectName} />
                </Suspense>
              ) : null}

              {!work.ok ? <ErrorPanel error={work.error} context="workItems.list" /> : (
                <>
                  {/* Lists show at once; record counts (derived per work item on the platform) stream in after. */}
                  {step.step < 8 ? (
                    <Suspense fallback={<Lists {...lists} readiness={null} />}><ListsWithCounts {...lists} /></Suspense>
                  ) : <Lists {...lists} readiness={new Map()} />}
                  {partial ? <p className="text-caption text-zinc-500 dark:text-zinc-400">Counts cover the {SDLC_SAMPLE} most recently updated work items.</p> : null}
                </>
              )}

              <nav aria-label="Previous and next step" className="grid gap-2 pt-2 sm:grid-cols-2">
                {prev ? <StepLink href={`/engineering/${prev.slug}${q}`} dir="prev" label={`Step ${prev.step}`} title={prev.title} /> : <span />}
                {next ? <StepLink href={`/engineering/${next.slug}${q}`} dir="next" label={step.step === 8 ? 'Back to step 1' : `Step ${next.step}`} title={next.title} /> : null}
              </nav>
            </div>

            {/* ── How the step works ── */}
            <aside className="space-y-4 xl:sticky xl:top-0 xl:self-start">
              <section aria-labelledby="h-flow" className="panel p-4">
                <h2 id="h-flow" className="mb-3 text-body font-semibold">How it works</h2>
                <Workflow steps={step.workflow} agentRole={agent?.role} />
              </section>
              <section aria-labelledby="h-deliv" className="panel p-4">
                <h2 id="h-deliv" className="mb-2 flex items-center justify-between text-body font-semibold">Deliverables <span className="text-caption font-normal text-zinc-500 tabular-nums">{step.deliverables.length}</span></h2>
                <ul className="space-y-1">
                  {step.deliverables.map((d) => <li key={d.kind} className="flex items-center gap-2 text-label text-zinc-700 dark:text-zinc-300"><FileText className="size-3.5 shrink-0 text-zinc-400" aria-hidden />{d.title}</li>)}
                </ul>
                <p className="mt-3 border-t border-line pt-2.5 text-caption text-zinc-500 dark:border-line-dark dark:text-zinc-400">{step.step === 8 ? 'Kept in Monitoring: incidents, their root cause analysis, and the bug work items filed from them.' : 'Recorded per work item and versioned: draft → in review → approved.'}</p>
              </section>
              <section aria-labelledby="h-tools" className="panel p-2">
                <h2 id="h-tools" className="px-2 pt-1 pb-1.5 text-caption font-medium text-zinc-500 dark:text-zinc-400">Manage</h2>
                <ul>
                  {step.tools.map((t) => (
                    <li key={t.href}>
                      <Link href={t.href} className="flex h-8 items-center gap-2 rounded-md px-2 text-label text-ink no-underline transition-colors hover:bg-hover hover:no-underline dark:text-zinc-100 dark:hover:bg-hover-dark">
                        <span className="flex-1 truncate">{t.label}</span><ArrowRight className="size-3.5 text-zinc-400" aria-hidden />
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            </aside>
          </div>
        </div>
      </div>
    </>
  );
}

function StepLink({ href, dir, label, title }: { href: string; dir: 'prev' | 'next'; label: string; title: string }) {
  return (
    <Link href={href} className={`group flex items-center gap-3 rounded-lg border border-line bg-canvas px-3 py-2.5 text-ink no-underline transition-colors hover:border-zinc-300 hover:no-underline dark:border-line-dark dark:bg-canvas-dark dark:text-zinc-100 dark:hover:border-zinc-600 ${dir === 'next' ? 'flex-row-reverse text-right sm:col-start-2' : ''}`}>
      {dir === 'prev' ? <ArrowLeft className="size-4 shrink-0 text-zinc-400 transition-transform group-hover:-translate-x-0.5" aria-hidden /> : <ArrowRight className="size-4 shrink-0 text-zinc-400 transition-transform group-hover:translate-x-0.5" aria-hidden />}
      <span className="min-w-0"><span className="block text-caption text-zinc-500 dark:text-zinc-400">{label}</span><span className="block truncate text-label font-medium">{title}</span></span>
    </Link>
  );
}

interface ListsProps { step: EngineeringStep; now: WorkItemRow[]; through: WorkItemRow[]; stopped: WorkItemRow[]; projectName: Map<string, string>; showProject: boolean; facts: (wi: string) => StepFacts; active: Readiness }

async function ListsWithCounts(p: ListsProps) {
  const more = await loadReadiness([...p.now, ...p.stopped, ...p.through].filter((w) => !p.active.has(w.workItemId)).slice(0, READINESS_LIMIT).map((w) => w.workItemId));
  return <Lists {...p} readiness={new Map([...p.active, ...more])} />;
}

/** `readiness` null = counts still loading (only the first READINESS_LIMIT items get counts). */
function Lists({ step, now, through, stopped, projectName, showProject, facts, active, readiness }: ListsProps & { readiness: Readiness | null }) {
  const counted = new Set([...now, ...stopped, ...through].filter((w) => !active.has(w.workItemId)).slice(0, READINESS_LIMIT).map((w) => w.workItemId));
  const common = { step, projectName, showProject, readiness: readiness ?? active, loadingCounts: readiness === null, counted, facts };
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

function WorkList({ id, step, title, items, projectName, showProject, empty, note, readiness, loadingCounts, counted, facts }: {
  id: string; step: EngineeringStep; title: string; items: WorkItemRow[]; projectName: Map<string, string>; showProject: boolean; empty?: string; note?: string | null;
  readiness: Readiness; loadingCounts: boolean; counted: Set<string>; facts: (wi: string) => StepFacts;
}) {
  const rd = (wi: string) => readiness.get(wi)?.get(step.step);
  const now = id === 'now';
  return (
    <section aria-labelledby={`h-${id}`}>
      <div className="mb-2.5 flex flex-wrap items-baseline gap-x-2">
        <h2 id={`h-${id}`} className="text-body font-semibold">{title}</h2>
        <span className="text-label text-zinc-500 tabular-nums dark:text-zinc-400">{items.length}</span>
        {note ? <span className="text-caption text-zinc-500 dark:text-zinc-400">· {note}</span> : null}
      </div>
      {items.length === 0 ? <p className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-label text-zinc-500 dark:border-line-dark dark:text-zinc-400">{empty}</p> : (
        <ul className={now ? 'grid gap-2.5 md:grid-cols-2 2xl:grid-cols-3' : 'divide-y divide-line overflow-hidden rounded-xl border border-line bg-canvas dark:divide-line-dark dark:border-line-dark dark:bg-canvas-dark'}>
          {items.map((w) => {
            const st = resolveStepState(w.status, step.step, facts(w.workItemId));
            const r = rd(w.workItemId);
            const meta = <>{showProject ? <>{projectName.get(w.projectId) ?? w.projectId} · </> : null}{STAGE_LABEL[w.status as WorkStatus] ?? w.status}</>;
            if (!now) {
              return (
                <li key={w.workItemId} className="flex items-center gap-2.5 px-3 py-2 text-label transition-colors hover:bg-hover/50 dark:hover:bg-hover-dark/50">
                  <StateGlyph state={st} />
                  <span className="shrink-0 text-caption tabular-nums text-zinc-500 dark:text-zinc-400">{shortKey(w.workItemId)}</span>
                  <Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="min-w-0 flex-1 truncate font-medium text-ink no-underline hover:underline dark:text-zinc-100" title={w.title}>{w.title}</Link>
                  <span className="hidden max-w-[12rem] truncate text-caption text-zinc-500 sm:block dark:text-zinc-400">{meta}</span>
                  {step.step < 8 ? <Link href={recordsHref(w.workItemId, step)} className="shrink-0 no-underline hover:underline"><RecordCount ready={r?.ready} total={r?.total} notApplicable={r?.notApplicable} state={st} loading={loadingCounts && counted.has(w.workItemId)} /></Link> : null}
                  <span className="w-16 shrink-0 text-right text-caption text-zinc-500 dark:text-zinc-400"><Ago iso={w.updatedAt} /></span>
                </li>
              );
            }
            return (
              <li key={w.workItemId} className="relative flex flex-col rounded-lg border border-line bg-canvas px-3 py-2.5 shadow-card transition-colors hover:border-zinc-300 dark:border-line-dark dark:bg-canvas-dark dark:hover:border-zinc-600">
                <div className="flex items-center gap-1.5">
                  <RiskIcon tier={w.riskTier} />
                  <span className="text-caption tabular-nums text-zinc-500 dark:text-zinc-400">{shortKey(w.workItemId)}</span>
                  <span className="ml-auto"><HolderBadge status={w.status} waiting={st === 'waiting'} /></span>
                </div>
                <Link href={`/work/${encodeURIComponent(w.workItemId)}`} title={w.title}
                  className="mt-1.5 line-clamp-2 text-body leading-snug font-medium text-ink no-underline after:absolute after:inset-0 after:rounded-lg hover:no-underline dark:text-zinc-100">{w.title}</Link>
                <p className="mt-1 truncate text-caption text-zinc-500 dark:text-zinc-400">{meta}</p>
                {step.step < 8 ? (
                  <div className="relative z-10 mt-2.5 flex flex-wrap items-center gap-1 border-t border-line pt-2 dark:border-line-dark">
                    {step.deliverables.map((d) => (
                      <Link key={d.kind} href={recordsHref(w.workItemId, step, d.kind)} className="inline-flex h-6 items-center gap-1 rounded-md border border-line px-1.5 text-caption text-zinc-700 no-underline transition-colors hover:bg-hover hover:text-ink hover:no-underline dark:border-line-dark dark:text-zinc-300 dark:hover:bg-hover-dark dark:hover:text-zinc-50">
                        <FileText className="size-3 text-zinc-400" aria-hidden />{d.title}
                      </Link>
                    ))}
                    <span className="ml-auto pl-1"><RecordCount ready={r?.ready} total={r?.total} notApplicable={r?.notApplicable} state={st} loading={loadingCounts && counted.has(w.workItemId)} /></span>
                  </div>
                ) : null}
                <span className="relative mt-2 flex items-center justify-between text-caption text-zinc-500 dark:text-zinc-400"><span>{STATE_TEXT[st]}</span><Ago iso={w.updatedAt} /></span>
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
    <section aria-labelledby="h-mon" className="space-y-4">
      <h2 id="h-mon" className="text-body font-semibold">Monitoring dashboard</h2>
      {summary.ok ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <StatTile label="Active incidents" value={summary.data.active} />
          <StatTile label="Environments monitored" value={`${summary.data.environments.filter((e) => e.monitored).length}/${summary.data.environments.length}`} />
          <StatTile label="Bugs filed (improvement backlog)" value={summary.data.bugsFiled} />
          <StatTile label="MTTR (30 days)" value={summary.data.mttrMinutes === null ? '-' : `${summary.data.mttrMinutes} min`} />
        </div>
      ) : <ErrorPanel error={summary.error} context="monitoring.summary" />}
      <div className="panel overflow-hidden">
        <h3 className="border-b border-line px-4 py-3 text-body font-semibold dark:border-line-dark">Incident reports & root cause analysis</h3>
        {!incidents.ok ? <div className="p-4"><ErrorPanel error={incidents.error} context="monitoring.incidents" /></div> : incidents.data.items.length === 0 ? <p className="px-4 py-6 text-center text-label text-zinc-500 dark:text-zinc-400">No incidents recorded.</p> : (
          <ul className="divide-y divide-line dark:divide-line-dark">
            {incidents.data.items.map((i) => (
              <li key={i.incidentId} className="flex flex-wrap items-start gap-x-3 gap-y-1 px-4 py-3 transition-colors hover:bg-hover/50 dark:hover:bg-hover-dark/50">
                <Badge value={i.severity} tone={severityTone(i.severity)} />
                <div className="min-w-0 flex-1">
                  <Link href={`/monitoring/${encodeURIComponent(i.incidentId)}`} className="text-body font-medium text-ink no-underline hover:underline dark:text-zinc-100">{i.title}</Link>
                  <p className="mt-0.5 text-caption text-zinc-500 dark:text-zinc-400">
                    {projectName.get(i.projectId) ?? i.projectId}
                    {i.rca ? <> · RCA: {i.rca.suspectedCause}</> : i.aiRca ? <> · RCA: {i.aiRca.summary}</> : ' · RCA pending'}
                  </p>
                  {i.bugWorkItemId ? <p className="mt-0.5 text-caption">Bug filed: <Link href={`/work/${encodeURIComponent(i.bugWorkItemId)}`}>{i.bugWorkItemId}</Link> (back to step 1)</p> : null}
                </div>
                <Badge value={i.status} tone={incidentTone(i.status)} />
                <span className="text-caption text-zinc-500"><Time iso={i.lastSeenAt} /></span>
              </li>
            ))}
          </ul>
        )}
        <Link href={`/monitoring${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`} className="flex h-9 items-center justify-center gap-1.5 border-t border-line text-label text-zinc-600 no-underline transition-colors hover:bg-hover hover:text-ink hover:no-underline dark:border-line-dark dark:text-zinc-300 dark:hover:bg-hover-dark">All incidents in Monitoring<ArrowRight className="size-3.5" aria-hidden /></Link>
      </div>
    </section>
  );
}
