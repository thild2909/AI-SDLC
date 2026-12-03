import { ArrowUpRight, Columns3, FolderClosed, List, Maximize2, MessageSquare, Plus, Settings2, X } from 'lucide-react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { ActivityFeed } from '@/components/issues/activity';
import { AgentAvatar, HolderBadge, OwnerChip } from '@/components/issues/agent';
import { loadFeedExtras } from '@/components/issues/feed-data';
import { BoardCard } from '@/components/issues/board-card';
import { RiskIcon, shortKey } from '@/components/issues/icons';
import { IssueList, StatusHeading, type IssueGroup } from '@/components/issues/views';
import { AddRepositoryForm, PROVIDER_LABEL } from '@/components/projects/forms';
import { ProjectChats } from '@/components/projects/project-chats';
import { PinProjectButton } from '@/components/projects/pin-project';
import { ErrorPanel, Mono, PageHeader, Time } from '@/components/ui';
import { canDeleteProjects, canManageProjects, canWrite } from '@/lib/auth';
import { DeleteProjectPanel, DeletionProgress, EditProjectForm } from '@/components/projects/manage-project';
import { settle, type Result } from '@/lib/errors';
import { falseCompletionGap, formatDateTime, formatRate, formatRelative, humanize, windowFrom } from '@/lib/format';
import { first, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api, type ServerApi } from '@/lib/server/trpc';
import type { RouterOutputs, WorkItemDetail, WorkItemRow } from '@/lib/trpc/types';
import { CLOSED, HUMAN_GATES, PIPELINE, isInFlight, stageOwner, type WorkStatus } from '@/lib/work';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Project' };

/** Work items sampled for this project's board (platform page cap). */
const SAMPLE = 200;
const VIEWS = ['board', 'list', 'chats', 'settings'] as const;
type View = (typeof VIEWS)[number];

export default async function ProjectPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const { id } = await params;
  const sp = await searchParams;
  const view: View = (VIEWS as readonly string[]).includes(first(sp.view) ?? '') ? first(sp.view) as View : 'board';
  const peekId = first(sp.peek);
  const client = await api();
  const win = windowFrom('30d', new Date());
  const [p, work, repos, kpi, session, peek] = await Promise.all([
    settle(client.projects.get.query({ id })),
    settle(client.workItems.list.query({ projectId: id, level: 'story', limit: SAMPLE })),
    view === 'settings' ? settle(client.projects.repositories.query({ id })) : Promise.resolve(null),
    view === 'settings' ? settle(client.metrics.kpi.query({ scope: `project:${id}`, from: win.from, to: win.to })) : Promise.resolve(null),
    getSession(),
    peekId ? settle(client.workItems.get.query({ id: peekId })) : Promise.resolve(null),
  ]);
  if (!p.ok) {
    if (p.error.code === 'NOT_FOUND') notFound();
    return <><PageHeader title="Project" subtitle={<Mono>{id}</Mono>} /><ErrorPanel error={p.error} context="projects.get" /></>;
  }
  const proj = p.data;
  const pid = encodeURIComponent(proj.projectId);
  const base = `/projects/${pid}`;
  const items = work.ok ? work.data.items : [];
  const deleting = proj.status === 'deleting';
  const canManage = canManageProjects(session, proj.projectId) && !deleting;
  const canDelete = canDeleteProjects(session, proj.projectId);
  const owner = `${session?.tenant ?? '-'}:${session?.principalId ?? session?.subject ?? 'anonymous'}`;
  const canFile = canWrite(session, proj.projectId) && !deleting;
  const newHref = `/work/new?projectId=${pid}`;
  const viewHref = (v: View) => `${base}${v === 'board' ? '' : `?view=${v}`}`;
  const inFlight = items.filter((w) => isInFlight(w.status)).length;
  const waiting = items.filter((w) => HUMAN_GATES.has(w.status)).length;

  // board: every stage that holds something, plus the core build stages so the flow reads left to right
  const CORE: WorkStatus[] = ['discovery', 'specified', 'in_progress', 'verifying', 'done'];
  const byStatus = (s: WorkStatus) => items.filter((w) => w.status === s).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const columns = [...PIPELINE, ...CLOSED].filter((s) => byStatus(s).length > 0 || (items.length > 0 && CORE.includes(s)));
  const groups: IssueGroup[] = [...PIPELINE, ...CLOSED].map((s) => ({ status: s, items: byStatus(s).map(toIssue) }));

  return (
    <>
      {/* ── Header ── */}
      <header className="mb-4 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="flex items-center gap-2 text-title-lg font-semibold tracking-tight">
            <FolderClosed className="size-5 shrink-0 text-zinc-500" strokeWidth={1.75} aria-hidden />
            <span className="truncate">{proj.name}</span>
            {proj.status !== 'active' ? <span className="rounded-full bg-zinc-100 px-2 text-caption font-medium text-zinc-600 dark:bg-white/10 dark:text-zinc-300">{humanize(proj.status)}</span> : null}
          </h1>
          <p className="mt-1 text-body text-zinc-500 dark:text-zinc-400">
            {work.ok ? <>{inFlight} in flight{waiting ? <> · <span className="text-orange-700 dark:text-orange-300">{waiting} waiting on a person</span></> : null} · </> : null}
            risk floor {proj.defaultRiskFloor} · {proj.policyProfile} policy
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <PinProjectButton owner={`${session?.tenant ?? '-'}:${session?.principalId ?? session?.subject ?? 'anonymous'}`} projectId={proj.projectId} />
          <Link href={`/engineering?projectId=${pid}`} className="btn-ghost !h-7 !text-label">Deliverables</Link>
          <Link href={`/analytics?scope=${encodeURIComponent(`project:${proj.projectId}`)}`} className="btn-ghost !h-7 !text-label">Metrics</Link>
          <Link href={`${base}/run`} className="btn-ghost !h-7 !text-label">Project run</Link>
          {canFile ? <Link href={newHref} className="btn !h-7 !px-2.5 !text-label"><Plus className="size-3.5" aria-hidden />New work item</Link> : null}
        </div>
      </header>

      <nav aria-label="Project views" className="mb-5 flex items-center gap-0.5 border-b border-line pb-2 dark:border-line-dark">
        <ViewLink href={viewHref('board')} on={view === 'board'} icon={<Columns3 className="size-3.5" aria-hidden />}>Board</ViewLink>
        <ViewLink href={viewHref('list')} on={view === 'list'} icon={<List className="size-3.5" aria-hidden />}>List{work.ok ? <span className="text-caption text-zinc-400 tabular-nums">{items.length}</span> : null}</ViewLink>
        <ViewLink href={viewHref('chats')} on={view === 'chats'} icon={<MessageSquare className="size-3.5" aria-hidden />}>Conversations</ViewLink>
        <ViewLink href={viewHref('settings')} on={view === 'settings'} icon={<Settings2 className="size-3.5" aria-hidden />}>Settings</ViewLink>
      </nav>

      {deleting ? <div className="panel mb-4 max-w-2xl"><DeletionProgress projectId={proj.projectId} owner={owner} /></div> : null}

      {(view === 'board' || view === 'list') && !work.ok ? <ErrorPanel error={work.error} context="workItems.list" /> : null}
      {(view === 'board' || view === 'list') && work.ok && items.length === 0 ? (
        <div className="flex flex-col items-center px-6 py-16 text-center">
          <span className="grid size-12 place-items-center rounded-full bg-zinc-100 text-zinc-500 dark:bg-white/[0.08] dark:text-zinc-400"><Columns3 className="size-6" aria-hidden /></span>
          <p className="mt-4 text-title-sm font-semibold">No work in this project yet</p>
          <p className="muted mt-1 max-w-md text-body">File the first work item and the agents take it from intake to release. Connect a repository in Settings so they can change code.</p>
          {canFile ? <Link href={newHref} className="btn mt-5">New work item</Link> : null}
        </div>
      ) : null}

      {/* ── Board ── */}
      {view === 'board' && items.length > 0 ? (
        <div className="-mx-4 flex items-start gap-3 overflow-x-auto px-4 pb-4 sm:-mx-6 sm:px-6" role="region" aria-label="Board" tabIndex={0}>
          {columns.map((s) => {
            const col = byStatus(s);
            const owner = stageOwner(s);
            return (
              <section key={s} aria-label={s} className="flex w-[272px] shrink-0 flex-col rounded-xl bg-zinc-100/70 p-2 dark:bg-white/[0.03]">
                <header className="mb-2 flex h-7 items-center gap-2 px-1">
                  <StatusHeading status={s} count={col.length} />
                  {owner.kind !== 'none' ? (
                    <span className="ml-auto inline-flex h-6 max-w-[150px] items-center rounded-md border border-line bg-canvas px-1.5 text-caption text-zinc-700 dark:border-line-dark dark:bg-canvas-dark dark:text-zinc-200" title={`Handled by ${owner.label}`}>
                      <OwnerChip owner={owner} size="xs" />
                    </span>
                  ) : <span className="ml-auto" />}
                  {canFile && s !== 'done' && !(CLOSED as readonly string[]).includes(s) ? <Link href={newHref} className="btn-ghost !size-6 !p-0" aria-label="New work item" title="New work item"><Plus className="size-3.5" aria-hidden /></Link> : null}
                </header>
                <ul className="flex min-h-[80px] flex-col gap-2">
                  {col.length === 0 ? <li className="py-6 text-center text-caption text-zinc-500 dark:text-zinc-400">Nothing here</li> : col.map((w) => (
                    <li key={w.workItemId}><BoardCard w={w} href={`${base}?peek=${encodeURIComponent(w.workItemId)}`} selected={w.workItemId === peekId} /></li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      ) : null}

      {view === 'list' && items.length > 0 ? <IssueList groups={groups} projectName={() => proj.name} {...(canFile ? { createHref: newHref } : {})} /> : null}

      {view === 'chats' ? (
        <ProjectChats owner={`${session?.tenant ?? '-'}:${session?.principalId ?? session?.subject ?? 'anonymous'}`}
          projectId={proj.projectId} projectName={proj.name} canChat={!!session} />
      ) : null}

      {view === 'settings' ? <SettingsView proj={proj} repos={repos} kpi={kpi} canManage={canManage} canDelete={canDelete && !deleting} owner={owner} /> : null}

      {/* ── Peek: a work item's activity next to the board ── */}
      {peekId && peek ? <Peek client={client} peek={peek} projectName={proj.name} closeHref={viewHref(view)} canWrite={canFile} /> : null}
    </>
  );
}

function toIssue(w: WorkItemRow) {
  return { workItemId: w.workItemId, title: w.title, description: w.description, kind: w.kind, status: w.status, riskTier: w.riskTier, autonomy: w.autonomy, projectId: w.projectId, ambiguityScore: w.ambiguityScore ?? null, updatedAt: w.updatedAt };
}

function ViewLink({ href, on, icon, children }: { href: string; on: boolean; icon: ReactNode; children: ReactNode }) {
  return (
    <Link href={href} aria-current={on ? 'page' : undefined}
      className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-body no-underline transition-colors hover:no-underline ${on ? 'bg-selected font-medium text-ink dark:bg-selected-dark dark:text-zinc-50' : 'text-zinc-500 hover:bg-hover hover:text-ink dark:text-zinc-400 dark:hover:bg-hover-dark dark:hover:text-zinc-50'}`}>
      {icon}{children}
    </Link>
  );
}

async function Peek({ client, peek, projectName, closeHref, canWrite: writer }: {
  client: ServerApi; peek: Result<WorkItemDetail>;
  projectName: string; closeHref: string; canWrite: boolean;
}) {
  return (
    <aside aria-label="Work item" className="fixed top-16 right-4 bottom-4 z-30 flex w-[min(560px,calc(100vw-2rem))] animate-fade-in flex-col overflow-hidden rounded-xl border border-line bg-canvas shadow-float dark:border-line-dark dark:bg-canvas-dark">
      {!peek.ok ? (
        <div className="p-4"><div className="mb-3 flex justify-end"><Link href={closeHref} scroll={false} className="btn-ghost !size-7 !p-0" aria-label="Close"><X className="size-4" aria-hidden /></Link></div><ErrorPanel error={peek.error} context="workItems.get" /></div>
      ) : <PeekBody client={client} w={peek.data} projectName={projectName} closeHref={closeHref} writer={writer} />}
    </aside>
  );
}

async function PeekBody({ client, w, projectName, closeHref, writer }: {
  client: ServerApi; w: WorkItemDetail; projectName: string; closeHref: string; writer: boolean;
}) {
  const href = `/work/${encodeURIComponent(w.workItemId)}`;
  const { questions, approval, result } = await loadFeedExtras(client, w.workItemId, w.planId);
  const owner = stageOwner(w.status);
  return (
    <>
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line pr-2 pl-4 dark:border-line-dark">
        <nav aria-label="Location" className="flex min-w-0 items-center gap-1.5 text-body">
          <FolderClosed className="size-4 shrink-0 text-zinc-500" strokeWidth={1.75} aria-hidden />
          <span className="truncate text-zinc-500 dark:text-zinc-400">{projectName}</span>
          <span className="text-faint" aria-hidden>›</span>
          <span className="font-medium">{shortKey(w.workItemId)}</span>
        </nav>
        <span className="ml-auto"><HolderBadge status={w.status} withName /></span>
        <Link href={href} className="btn-ghost !size-7 !p-0" aria-label="Open full page" title="Open full page"><Maximize2 className="size-3.5" aria-hidden /></Link>
        <Link href={closeHref} scroll={false} className="btn-ghost !size-7 !p-0" aria-label="Close" title="Close"><X className="size-4" aria-hidden /></Link>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <h2 className="text-title font-semibold leading-snug">{w.title}</h2>
        <p className="mt-1 flex items-center gap-1.5 text-label text-zinc-500 dark:text-zinc-400"><RiskIcon tier={w.riskTier} />{w.riskTier} · {humanize(w.kind)} · created <Time iso={w.createdAt} /></p>
        {w.description ? <p className="mt-3 line-clamp-4 text-body whitespace-pre-line text-zinc-700 dark:text-zinc-300">{w.description}</p> : null}
        <div className="mt-6">
          <ActivityFeed transitions={w.timeline} current={w.status} questions={questions.ok ? questions.data.items : []} canAnswer={writer}
            tasks={w.tasks.map((t) => ({ taskId: t.taskId, title: t.title, status: t.status, role: t.role }))} tasksHref={`${href}?tab=tasks`}
            planApproved={approval} result={result} />
        </div>
      </div>
      <footer className="flex shrink-0 items-center gap-2 border-t border-line bg-zinc-50/70 px-4 py-2.5 dark:border-line-dark dark:bg-white/[0.02]">
        <AgentAvatar role={owner.kind === 'agent' ? owner.role : null} person={owner.kind === 'person'} />
        <span className="min-w-0 flex-1 truncate text-label text-zinc-600 dark:text-zinc-300">{owner.kind === 'person' ? 'This needs a decision from a person.' : owner.kind === 'agent' ? `${owner.label} has it.` : 'Finished.'}</span>
        {HUMAN_GATES.has(w.status) ? <Link href="/inbox" className="btn-secondary !h-7 !text-label">Open inbox</Link> : null}
        <Link href={href} className="btn !h-7 !text-label">Open<ArrowUpRight className="size-3.5" aria-hidden /></Link>
      </footer>
    </>
  );
}

function SettingsView({ proj, repos, kpi, canManage, canDelete, owner }: {
  proj: { projectId: string; name: string; defaultRiskFloor: string; policyProfile: string; status: string; createdAt: string };
  repos: Result<RouterOutputs['projects']['repositories']> | null;
  kpi: Result<RouterOutputs['metrics']['kpi']> | null;
  canManage: boolean; canDelete: boolean; owner: string;
}) {
  const k = kpi?.ok ? kpi.data.kpis : null;
  const gap = k ? falseCompletionGap(k.taskCompletionRate, k.verifiedSuccessRate) : null;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <section aria-labelledby="h-repos" className="panel p-4 lg:row-span-2">
        <h2 id="h-repos" className="mb-3 text-body font-semibold">Repositories</h2>
        {!repos ? null : !repos.ok ? <p className="muted text-body">Could not load repositories: {repos.error.message}</p> : repos.data.items.length === 0 ? (
          <p className="muted mb-3 text-body">No repository connected. Agents need one to change code.</p>
        ) : (
          <ul className="mb-3 divide-y divide-line rounded-lg border border-line dark:divide-line-dark dark:border-line-dark">
            {repos.data.items.map((r) => (
              <li key={r.repoId} className="min-w-0 px-3 py-2">
                <p className="truncate font-mono text-label" title={r.externalRef}>{r.externalRef}</p>
                <p className="muted text-caption">{PROVIDER_LABEL[r.provider]}, branch {r.defaultBranch}{r.appInstallationRef ? ', app installed' : ''}</p>
              </li>
            ))}
          </ul>
        )}
        {canManage && repos ? <AddRepositoryForm projectId={proj.projectId} open={repos.ok && repos.data.items.length === 0} /> : null}
      </section>

      <section aria-labelledby="h-delivery" className="panel p-4">
        <h2 id="h-delivery" className="mb-3 text-body font-semibold">Last 30 days</h2>
        {!k ? <p className="muted text-body">Delivery metrics are unavailable{kpi && !kpi.ok ? `: ${kpi.error.message}` : ''}.</p> : k.tasks === 0 ? (
          <p className="muted text-body">No agent tasks finished in the last 30 days.</p>
        ) : (
          <dl className="grid grid-cols-2 gap-3">
            <div><dt className="muted text-caption">Verified as done</dt><dd className="text-display-sm font-semibold tabular-nums">{formatRate(k.verifiedSuccessRate)}</dd><dd className="muted text-caption">{k.verifiedTasks} of {k.tasks} tasks</dd></div>
            <div><dt className="muted text-caption">Claimed by agents</dt><dd className="text-display-sm font-semibold tabular-nums">{formatRate(k.taskCompletionRate)}</dd><dd className="muted text-caption">{k.claimedTasks} of {k.tasks} tasks</dd></div>
            {gap !== null && gap > 0 ? <p className="col-span-2 text-label text-amber-700 dark:text-amber-400">Agents claimed {formatRate(gap)} more than verification confirmed.</p> : null}
          </dl>
        )}
      </section>

      <section aria-labelledby="h-settings" className="panel p-4">
        <h2 id="h-settings" className="mb-3 text-body font-semibold">Project</h2>
        <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-label">
          <dt className="muted">Risk floor</dt><dd>{proj.defaultRiskFloor}</dd>
          <dt className="muted">Policy</dt><dd>{proj.policyProfile}</dd>
          <dt className="muted">Status</dt><dd>{humanize(proj.status)}</dd>
          <dt className="muted">Created</dt><dd><Time iso={proj.createdAt} /></dd>
          <dt className="muted">ID</dt><dd className="font-mono text-caption break-all select-all">{proj.projectId}</dd>
        </dl>
        {canManage ? <EditProjectForm projectId={proj.projectId} name={proj.name} policyProfile={proj.policyProfile} defaultRiskFloor={proj.defaultRiskFloor} /> : null}
      </section>

      {canDelete ? <DeleteProjectPanel projectId={proj.projectId} name={proj.name} owner={owner} /> : null}
    </div>
  );
}
