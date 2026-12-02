import { Bug, FlaskConical, PackagePlus, Repeat2, Siren, Wrench, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { AddRepositoryForm, PROVIDER_LABEL } from '@/components/projects/forms';
import { ProjectChats } from '@/components/projects/project-chats';
import { BackLink, ErrorPanel, Mono, PageHeader, Time } from '@/components/ui';
import { PipelineRail } from '@/components/work/pipeline-rail';
import { StageTrack } from '@/components/work/stage-track';
import { canManageProjects, canWrite } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { falseCompletionGap, formatDateTime, formatRate, formatRelative, humanize, windowFrom } from '@/lib/format';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';
import type { WorkItemRow } from '@/lib/trpc/types';
import { HUMAN_GATES, isClosed, isInFlight, pipelineCounts, type WorkStatus } from '@/lib/work';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Project' };

/** Work items sampled for this project's counts and lists (platform page cap). */
const SAMPLE = 200;
const KIND_ICON: Record<string, LucideIcon> = { feature: PackagePlus, bug: Bug, refactor: Repeat2, chore: Wrench, spike: FlaskConical, incident: Siren };

export default async function ProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const client = await api();
  const win = windowFrom('30d', new Date());
  const [p, work, repos, kpi, session] = await Promise.all([
    settle(client.projects.get.query({ id })),
    settle(client.workItems.list.query({ projectId: id, limit: SAMPLE })),
    settle(client.projects.repositories.query({ id })),
    settle(client.metrics.kpi.query({ scope: `project:${id}`, from: win.from, to: win.to })),
    getSession(),
  ]);
  if (!p.ok) {
    if (p.error.code === 'NOT_FOUND') notFound();
    return <><PageHeader title="Project" subtitle={<Mono>{id}</Mono>} /><ErrorPanel error={p.error} context="projects.get" /></>;
  }
  const proj = p.data;
  const pid = encodeURIComponent(proj.projectId);
  const items = work.ok ? work.data.items : [];
  const counts = work.ok ? pipelineCounts(items, !!work.data.nextCursor) : null;
  const byRecent = [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const waiting = byRecent.filter((w) => HUMAN_GATES.has(w.status));
  const moving = byRecent.filter((w) => isInFlight(w.status) && !HUMAN_GATES.has(w.status));
  const finished = byRecent.filter((w) => w.status === 'done' || isClosed(w.status)).slice(0, 5);
  const canManage = canManageProjects(session, proj.projectId);
  const canFile = canWrite(session, proj.projectId);
  const hrefFor = (s: WorkStatus | undefined) => `/work?projectId=${pid}${s ? `&status=${s}` : ''}`;
  const k = kpi.ok ? kpi.data.kpis : null;
  const gap = k ? falseCompletionGap(k.taskCompletionRate, k.verifiedSuccessRate) : null;

  return (
    <>
      <BackLink href="/projects" label="Projects" />

      <header className="mb-8 flex flex-wrap items-start justify-between gap-x-8 gap-y-4">
        <div className="min-w-0">
          <h1 className="text-[28px] leading-tight font-semibold tracking-tight">{proj.name}</h1>
          <p className="mt-2 max-w-[68ch] text-[15px] text-zinc-600 dark:text-zinc-400">
            Agent tasks here run at risk {proj.defaultRiskFloor} or higher, under the {proj.policyProfile} policy profile.
            {proj.status !== 'active' ? <> This project is <strong className="font-medium">{proj.status}</strong>.</> : null}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href={`/engineering?projectId=${pid}`} className="btn-secondary">SDLC deliverables</Link>
          <Link href={`/analytics?scope=${encodeURIComponent(`project:${proj.projectId}`)}`} className="btn-secondary">Delivery metrics</Link>
          <Link href={`/projects/${pid}/run`} className="btn-secondary">Project run</Link>
          {canFile ? <Link href={`/request?project=${pid}`} className="btn-secondary">Start a project run</Link> : null}
          {canFile ? <Link href={`/work/new?projectId=${pid}`} className="btn">New work item</Link> : null}
        </div>
      </header>

      <ProjectChats owner={`${session?.tenant ?? '-'}:${session?.principalId ?? session?.subject ?? 'anonymous'}`}
        projectId={proj.projectId} projectName={proj.name} canChat={!!session} />

      {counts ? <PipelineRail counts={counts} active={undefined} hrefFor={hrefFor} /> : null}

      <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="min-w-0 space-y-10">
          {!work.ok ? <ErrorPanel error={work.error} context="workItems.list" /> : items.length === 0 ? (
            <div className="rounded-xl border border-dashed border-line px-6 py-12 text-center dark:border-line-dark">
              <p className="text-[15px] font-medium">No work in this project yet</p>
              <p className="muted mx-auto mt-1 max-w-md text-sm">{repos.ok && repos.data.items.length === 0 ? 'Connect the repository the agents should work on, then file the first work item.' : 'File the first work item and the agents take it from intake to release.'}</p>
              {canFile ? <Link href={`/work/new?projectId=${pid}`} className="btn mt-5">New work item</Link> : null}
            </div>
          ) : (
            <>
              {waiting.length ? (
                <WorkGroup id="waiting" title="Waiting on a person" note="Answer or approve these so the agents can continue." tone="person" items={waiting} />
              ) : null}
              <WorkGroup id="moving" title="Moving" note={moving.length ? 'The agents have these.' : null} items={moving}
                empty={waiting.length ? 'Nothing else is in flight.' : 'Nothing is in flight right now.'} />
              {finished.length ? <WorkGroup id="finished" title="Recently finished" items={finished} muted /> : null}
              <p className="text-sm"><Link href={hrefFor(undefined)}>All work items in {proj.name}</Link></p>
            </>
          )}
        </div>

        <aside className="space-y-10 text-sm">
          <section aria-labelledby="h-repos">
            <h2 id="h-repos" className="mb-3 text-base font-semibold">Repositories</h2>
            {!repos.ok ? <p className="muted">Could not load repositories: {repos.error.message}</p> : repos.data.items.length === 0 ? (
              <p className="muted mb-3">No repository connected. Agents need one to change code.</p>
            ) : (
              <ul className="mb-3 space-y-3">
                {repos.data.items.map((r) => (
                  <li key={r.repoId} className="min-w-0">
                    <p className="truncate font-mono text-[13px]" title={r.externalRef}>{r.externalRef}</p>
                    <p className="muted text-xs">{PROVIDER_LABEL[r.provider]}, branch {r.defaultBranch}{r.appInstallationRef ? ', app installed' : ''}</p>
                  </li>
                ))}
              </ul>
            )}
            {canManage ? <AddRepositoryForm projectId={proj.projectId} open={repos.ok && repos.data.items.length === 0} /> : null}
          </section>

          <section aria-labelledby="h-delivery">
            <h2 id="h-delivery" className="mb-3 text-base font-semibold">Last 30 days</h2>
            {!k ? <p className="muted">Delivery metrics are unavailable{kpi.ok ? '' : `: ${kpi.error.message}`}.</p> : k.tasks === 0 ? (
              <p className="muted">No agent tasks finished in the last 30 days.</p>
            ) : (
              <dl className="space-y-3">
                <Metric label="Verified as done" value={formatRate(k.verifiedSuccessRate)} detail={`${k.verifiedTasks} of ${k.tasks} tasks passed verification`} />
                <Metric label="Claimed done by agents" value={formatRate(k.taskCompletionRate)} detail={`${k.claimedTasks} of ${k.tasks} tasks`} />
                {gap !== null && gap > 0 ? (
                  <p className="text-amber-700 dark:text-amber-400">Agents claimed {formatRate(gap)} more than verification confirmed.</p>
                ) : null}
              </dl>
            )}
          </section>

          <section aria-labelledby="h-settings">
            <h2 id="h-settings" className="mb-3 text-base font-semibold">Settings</h2>
            <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-2">
              <dt className="muted">Risk floor</dt><dd>{proj.defaultRiskFloor}</dd>
              <dt className="muted">Policy</dt><dd>{proj.policyProfile}</dd>
              <dt className="muted">Status</dt><dd>{humanize(proj.status)}</dd>
              <dt className="muted">Created</dt><dd><Time iso={proj.createdAt} /></dd>
              <dt className="muted">ID</dt><dd className="font-mono text-xs break-all select-all">{proj.projectId}</dd>
            </dl>
          </section>
        </aside>
      </div>
    </>
  );
}

function Metric({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div>
      <dt className="muted">{label}</dt>
      <dd><span className="text-xl font-semibold tabular-nums">{value}</span> <span className="muted text-xs">{detail}</span></dd>
    </div>
  );
}

/** A titled group of work items: kind icon + title, position on the pipeline, last update. */
function WorkGroup({ id, title, note, items, empty, tone, muted = false }: {
  id: string; title: string; note?: string | null; items: WorkItemRow[]; empty?: string; tone?: 'person'; muted?: boolean;
}) {
  return (
    <section aria-labelledby={`h-${id}`} className={tone === 'person' ? 'border-l-[3px] border-amber-500 pl-5 dark:border-amber-400' : ''}>
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3">
        <h2 id={`h-${id}`} className="text-lg font-semibold">{title} <span className="muted text-sm font-normal tabular-nums">{items.length}</span></h2>
        {note ? <p className="muted text-sm">{note}</p> : null}
      </div>
      {items.length === 0 ? <p className="muted text-sm">{empty}</p> : (
        <ul className={`divide-y divide-zinc-100 dark:divide-zinc-800 ${muted ? 'text-zinc-600 dark:text-zinc-400' : ''}`}>
          {items.map((w) => <WorkRow key={w.workItemId} w={w} />)}
        </ul>
      )}
    </section>
  );
}

function WorkRow({ w }: { w: WorkItemRow }): ReactNode {
  const Icon = KIND_ICON[w.kind] ?? PackagePlus;
  return (
    <li className="group grid items-start gap-x-6 gap-y-2 py-3 sm:grid-cols-[minmax(0,1fr)_12rem_5.5rem]">
      <div className="flex min-w-0 gap-3">
        <Icon className="mt-0.5 size-4 shrink-0 text-zinc-400 dark:text-zinc-500" strokeWidth={1.75} aria-label={humanize(w.kind)} role="img" />
        <div className="min-w-0">
          <Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="font-medium text-inherit no-underline group-hover:underline" title={w.workItemId}>{w.title}</Link>
          {/^T[2-4]$/.test(w.riskTier) ? <span className="ml-2 text-xs text-amber-700 tabular-nums dark:text-amber-400" title={`Risk tier ${w.riskTier}`}>{w.riskTier}</span> : null}
        </div>
      </div>
      <StageTrack status={w.status} />
      <time dateTime={w.updatedAt} title={formatDateTime(w.updatedAt)} className="text-sm whitespace-nowrap text-zinc-500 sm:text-right dark:text-zinc-400">{formatRelative(w.updatedAt)}</time>
    </li>
  );
}
