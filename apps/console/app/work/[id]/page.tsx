import { Bug, FlaskConical, Layers, LineChart, Network, PackagePlus, Repeat2, ShieldCheck, Siren, Wrench, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { WorkItemArchitecture } from '@/components/architecture/work-item-architecture';
import { AttachmentsPanel } from '@/components/backlog/attachments-panel';
import { DagView } from '@/components/dag-view';
import { Markdown } from '@/components/markdown';
import { Badge, BackLink, ErrorPanel, Mono, PageHeader, TabNav, Time } from '@/components/ui';
import { ProgressRing, RiskIcon, StatusIcon, riskLabel, shortKey } from '@/components/issues/icons';
import { WorkItemActions } from '@/components/work/actions';
import { ApprovalDetails, hasApprovalDetails } from '@/components/work/approval-details';
import { AutopilotToggle } from '@/components/work/autopilot-toggle';
import { WorkItemAutoRefresh } from '@/components/work/auto-refresh';
import { LifecycleHistory, LifecycleRail } from '@/components/work/lifecycle-rail';
import { LiveTasks } from '@/components/work/live-tasks';
import { AmendForm, ApprovePlanButton, ApproveSpecButton } from '@/components/work/spec-actions';
import { requesterMayApprove } from '@/lib/approval-rules';
import { LEVEL_LABEL, PRIORITY_LABEL, type Level as BacklogLevel, type Priority } from '@/lib/backlog';
import { canApprove, canWrite } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { formatDateTime, humanize } from '@/lib/format';
import { first, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';
import { TERMINAL } from '@/lib/timeline';
import { STAGE_LABEL, nowState, questionsSignature, type NowTone, type WorkStatus } from '@/lib/work';
import { QaSection } from './qa-section';
import { ActivityFeed } from '@/components/issues/activity';
import { HolderBadge } from '@/components/issues/agent';
import { loadFeedExtras } from '@/components/issues/feed-data';
import { ResultSection } from './result-section';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Work item' };

const KIND_ICON: Record<string, LucideIcon> = { feature: PackagePlus, bug: Bug, refactor: Repeat2, chore: Wrench, spike: FlaskConical, incident: Siren };
const NOW_TONE: Record<NowTone, string> = {
  person: 'border-l-orange-500 dark:border-l-orange-400',
  agents: 'border-l-brand-600 dark:border-l-brand-400',
  done: 'border-l-emerald-600 dark:border-l-emerald-400',
  stopped: 'border-l-zinc-400 dark:border-l-zinc-500',
};
const SPEC_STATUS: Record<string, string> = { draft: 'draft', in_review: 'in review', approved: 'approved', superseded: 'superseded', rejected: 'rejected' };
const TABS = ['overview', 'spec', 'plan', 'tasks', 'result', 'quality'] as const;
type Tab = (typeof TABS)[number];
/** Long descriptions show their first paragraphs; the rest folds away. */
const LEAD_PARAGRAPHS = 2;

/** Amber dot on a tab that needs someone's attention. */
const Attention = ({ label }: { label: string }) => <span className="size-1.5 rounded-full bg-amber-500 dark:bg-amber-400" role="img" aria-label={label} />;

export default async function WorkItemPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const { id } = await params;
  const sp = await searchParams;
  const client = await api();
  const session = await getSession();
  const wi = await settle(client.workItems.get.query({ id }));
  if (!wi.ok) {
    if (wi.error.code === 'NOT_FOUND') notFound();
    return <><PageHeader title="Work item" subtitle={<Mono>{id}</Mono>} /><ErrorPanel error={wi.error} context="workItems.get" /></>;
  }
  const w = wi.data;
  // epics / features are planning containers: their page is the PRD view
  if (w.level !== 'story') redirect(`/backlog/${encodeURIComponent(id)}`);
  const requestedTab = first(sp.tab);
  const tab: Tab = (TABS as readonly string[]).includes(requestedTab ?? '') ? requestedTab as Tab : 'overview';
  const requestedV = Number(first(sp.v));
  const version = w.spec ? (Number.isInteger(requestedV) && requestedV > 0 ? requestedV : w.spec.currentVersion) : null;
  const terminal = TERMINAL.has(w.status);
  const [questions, spec, plan, inbox, project, arch] = await Promise.all([
    settle(client.workItems.questions.query({ id })),
    tab === 'spec' && w.spec && version ? settle(client.specs.version.query({ specId: w.spec.specId, version })) : Promise.resolve(null),
    w.planId ? settle(client.plans.get.query({ id: w.planId })) : Promise.resolve(null),
    terminal ? Promise.resolve(null) : settle(client.inbox.list.query({ status: 'open', limit: 100 })),
    settle(client.projects.get.query({ id: w.projectId })),
    tab === 'plan' ? settle(client.architecture.forWorkItem.query({ workItemId: id })) : Promise.resolve(null),
  ]);
  const extras = tab === 'overview' ? await loadFeedExtras(client, id, null) : null;
  const feedResult = extras?.result ?? null;
  // what this work item is waiting for right now (open inbox items targeting it)
  const waiting = inbox?.ok ? inbox.data.items.filter((i) => i.workItemId === w.workItemId) : [];
  const me = session?.principalId ?? session?.subject ?? null;
  // project-scoped role bindings count on this work item's project (platform hasProjectRole)
  const writer = canWrite(session, w.projectId); const approver = canApprove(session, w.projectId);

  const qs = questions.ok ? questions.data.items : [];
  const openQs = qs.filter((q) => q.status === 'open');
  const now = nowState({
    status: w.status, waitingOnPeople: waiting.length, openQuestions: openQs.length, blockingQuestions: openQs.filter((q) => q.blocking).length,
    tasks: w.tasks, lastReason: w.timeline.at(-1)?.reason ?? null,
  });
  const projectName = project.ok ? project.data.name : w.projectId;
  const Icon = KIND_ICON[w.kind] ?? PackagePlus;
  const tasksDone = w.tasks.filter((t) => t.status === 'completed').length;
  const currentSpecStatus = w.spec?.versions.find((v) => v.version === w.spec!.currentVersion)?.status ?? null;
  const specPending = currentSpecStatus === 'draft' || currentSpecStatus === 'in_review';
  const planPending = !!plan?.ok && !plan.data.approval;
  const enc = encodeURIComponent(w.workItemId);
  const tabHref = (t: Tab) => `/work/${enc}${t === 'overview' ? '' : `?tab=${t}`}`;
  const tabLabel = (label: string, attention: string | null) => <>{label}{attention ? <Attention label={attention} /> : null}</>;

  const tabs = [
    { t: 'overview' as const, label: tabLabel('Overview', waiting.length || openQs.length ? 'needs input' : null), count: openQs.length || undefined },
    { t: 'spec' as const, label: tabLabel('Specification', specPending ? 'awaiting approval' : null) },
    { t: 'plan' as const, label: tabLabel('Plan & design', planPending ? 'awaiting approval' : null) },
    { t: 'tasks' as const, label: tabLabel('Tasks', null), count: w.tasks.length ? w.tasks.length : undefined },
    { t: 'result' as const, label: tabLabel('Result', null) },
    { t: 'quality' as const, label: tabLabel('Quality', null) },
  ];

  const paragraphs = w.description.trim() ? w.description.trim().split(/\n\s*\n/) : [];
  const lead = paragraphs.slice(0, LEAD_PARAGRAPHS).join('\n\n');
  const more = paragraphs.slice(LEAD_PARAGRAPHS).join('\n\n');

  return (
    <>
      <WorkItemAutoRefresh workItemId={w.workItemId} status={w.status} active={!terminal}
        questionsSignature={questions.ok ? questionsSignature(questions.data.items) : ''} />

      <BackLink href="/work" label="Work items" trail={[{ href: `/work?projectId=${encodeURIComponent(w.projectId)}`, label: projectName }, { label: shortKey(w.workItemId) }]} />

      <div className="grid gap-x-10 gap-y-8 xl:grid-cols-[minmax(0,1fr)_288px]">
      <div className="min-w-0 [overflow-wrap:anywhere]">
      {/* ── Header: title, parent line, actions ── */}
      <header className="mb-5 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-[28rem]">
          <h1 className="text-display-sm leading-snug font-semibold break-words text-balance">{w.title}</h1>
          <p className="mt-2 flex flex-wrap items-center gap-x-1.5 text-label text-zinc-500 dark:text-zinc-400">
            <Icon className="size-3.5" aria-hidden />{humanize(w.kind)}
            {w.backlog?.parent ? <> in <Link href={`/backlog/${encodeURIComponent(w.backlog.parent.workItemId)}`} className="text-zinc-700 dark:text-zinc-300">{w.backlog.parent.title}</Link></> : null}
            <span aria-hidden>·</span>{projectName}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <HolderBadge status={w.status} withName />
          {writer ? <WorkItemActions workItemId={w.workItemId} terminal={terminal} status={w.status} /> : null}
        </div>
      </header>

      <LifecycleRail transitions={w.timeline} current={w.status} />

      <TabNav label="Work item sections" className="mt-6 mb-6"
        items={tabs.map((x) => ({ href: tabHref(x.t), label: x.label, active: x.t === tab, count: x.count }))} />

      {tab === 'overview' ? (
        <div className="min-w-0 space-y-10">
          <div className="contents">
            {/* ── Now ── */}
            <section aria-labelledby="h-now" className={`panel border-l-[3px] px-4 py-3 ${NOW_TONE[now.tone]}`}>
              <h2 id="h-now" className="text-body font-semibold">{now.headline}</h2>
              {now.detail ? <p className="muted mt-0.5 text-body">{now.detail}</p> : null}
              {waiting.length ? (
                <ul className="mt-3 divide-y divide-line border-t border-line dark:divide-line-dark dark:border-line-dark">
                  {waiting.map((i) => {
                    const mine = i.kind === 'approval' && me !== null && i.approval.requestedBy.endsWith(`:${me}`);
                    const mayApprove = i.kind === 'approval' && approver && (!mine || requesterMayApprove(i.approval.action, i.package.riskTier));
                    const title = i.kind === 'approval' && i.approval.action.startsWith('spec:') ? 'Approve the specification'
                      : i.kind === 'approval' && i.approval.action.startsWith('plan:') ? 'Approve the plan' : i.title;
                    const action = i.kind === 'approval'
                      ? (mayApprove ? <Link href="/inbox?kind=approval" className="btn !py-1 text-[13px]">Review in inbox</Link>
                        : <span className="muted text-xs">{mine ? 'You requested it: someone else must approve' : 'Needs an approver'}</span>)
                      : i.kind === 'question' ? <a href="#questions" className="btn-secondary !h-7 !text-label">Answer below</a>
                        : <Link href="/inbox" className="btn-secondary !py-1 text-[13px]">Retry or cancel</Link>;
                    return (
                      <li key={i.inboxItemId} className="py-3 text-sm">
                        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                          <div className="min-w-0">
                            <p className="font-medium">{title}</p>
                            <p className="muted text-xs">Since <Time iso={i.createdAt} />{i.slaDueAt ? <> · due <Time iso={i.slaDueAt} /></> : null}</p>
                          </div>
                          {action}
                        </div>
                        {i.kind === 'approval' && hasApprovalDetails(i.package.details) ? (
                          <details className="mt-2">
                            <summary className="muted cursor-pointer text-[13px] select-none">What is being approved</summary>
                            <div className="mt-2"><ApprovalDetails details={i.package.details} /></div>
                          </details>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </section>

            {/* ── Description ── */}
            <Block id="description" title="Description">
              {!paragraphs.length ? <p className="muted text-sm">No description.</p> : (
                <div className="max-w-[72ch] text-zinc-800 dark:text-zinc-200">
                  <div className="prose-chat"><Markdown text={lead} /></div>
                  {more ? (
                    <details className="mt-1">
                      <summary className="cursor-pointer text-sm font-medium text-brand-700 select-none dark:text-brand-300">Show the full description</summary>
                      <div className="prose-chat mt-1"><Markdown text={more} /></div>
                    </details>
                  ) : null}
                </div>
              )}
            </Block>

            {/* ── Requirement sources (backlog attachments) ── */}
            {w.backlog ? (
              <Block id="sources" title="Requirement sources" note={w.backlog.attachments.length ? `${w.backlog.attachments.length} attached` : null}>
                <AttachmentsPanel workItemId={w.workItemId} attachments={w.backlog.attachments} canWrite={writer && !terminal}
                  hint={w.status === 'intake' ? null : 'Sources added now are used on the next rework.'} />
              </Block>
            ) : null}

            {/* ── Activity: status changes + what the agents produced (questions, plan, result) ── */}
            <Block id="activity" title="Activity" note={qs.length ? `${openQs.length} open question${openQs.length === 1 ? '' : 's'}` : null}>
              {!questions.ok ? <ErrorPanel error={questions.error} context="workItems.questions" /> : null}
              <ActivityFeed transitions={w.timeline} current={w.status} questions={qs} canAnswer={writer}
                tasks={w.tasks.map((t) => ({ taskId: t.taskId, title: t.title, status: t.status, role: t.role }))} tasksHref={tabHref('tasks')}
                planApproved={plan?.ok && plan.data.approval ? { by: plan.data.approval.approvedBy, at: plan.data.approval.approvedAt } : null}
                result={feedResult} />
              <details className="mt-6">
                <summary className="cursor-pointer text-label text-zinc-500 select-none dark:text-zinc-400">Full transition log</summary>
                <div className="mt-3"><LifecycleHistory transitions={w.timeline} current={w.status} /></div>
              </details>
            </Block>
          </div>

        </div>
      ) : null}

      {/* ── Specification ── */}
      {tab === 'spec' ? (
        <div className="max-w-5xl space-y-8">
          {!w.spec ? <p className="muted text-sm">No specification yet. The agents draft one after the questions are answered.</p>
            : !spec ? null : !spec.ok ? <ErrorPanel error={spec.error} context="specs.version" /> : (
              <>
                <section className="panel p-5" aria-label="Specification summary">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      {w.spec.versions.length > 1 ? (
                        <nav aria-label="Spec versions" className="flex flex-wrap gap-1 rounded-xl bg-zinc-100 p-1 dark:bg-sidebar-dark">
                          {w.spec.versions.map((v) => (
                            <Link key={v.version} href={`/work/${enc}?tab=spec&v=${v.version}`} aria-current={v.version === version ? 'page' : undefined} title={SPEC_STATUS[v.status] ?? v.status}
                              className="pill !px-2.5 !py-0.5">v{v.version}</Link>
                          ))}
                        </nav>
                      ) : <span className="font-medium">v{spec.data.version}</span>}
                      <Badge value={spec.data.status} label={SPEC_STATUS[spec.data.status] ?? spec.data.status} />
                      {spec.data.approvedBy ? <span className="muted text-xs">by {spec.data.approvedBy}, {formatDateTime(spec.data.approvedAt)}</span> : null}
                    </div>
                    {approver && (spec.data.status === 'draft' || spec.data.status === 'in_review') ? <ApproveSpecButton specId={spec.data.specId} version={spec.data.version} /> : null}
                  </div>
                  <p className="eyebrow mt-4">Goal</p>
                  <p className="mt-1 max-w-[72ch] text-[16px] leading-7">{spec.data.body.goal}</p>
                </section>

                <Block id="acceptance" title="Acceptance criteria" note={String(spec.data.body.acceptanceCriteria.length)}>
                  <ol className="panel divide-y divide-line overflow-hidden dark:divide-line-dark">
                    {spec.data.body.acceptanceCriteria.map((ac) => (
                      <li key={ac.acId} className="px-4 py-3.5 text-sm sm:px-5">
                        <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
                          <span className="shrink-0 rounded bg-zinc-100 px-1.5 font-mono text-xs leading-5 text-zinc-600 dark:bg-hover-dark dark:text-zinc-300">{ac.acId}</span>
                          <p className="min-w-0 flex-1 basis-64 leading-6">{ac.statement}</p>
                          <span className="muted shrink-0 text-xs" title="Verification method and minimum proof level">{ac.verificationMethods.map(humanize).join(', ')} · {ac.minProofLevel}</span>
                        </div>
                        {ac.given || ac.when || ac.then ? (
                          <dl className="mt-2 grid grid-cols-[3.25rem_minmax(0,1fr)] gap-x-2 gap-y-0.5 rounded-lg bg-zinc-50 px-3 py-2 text-[13px] text-zinc-700 sm:ml-14 dark:bg-white/[0.03] dark:text-zinc-300">
                            {ac.given ? <><dt className="font-medium text-zinc-500 dark:text-zinc-400">Given</dt><dd>{ac.given}</dd></> : null}
                            {ac.when ? <><dt className="font-medium text-zinc-500 dark:text-zinc-400">When</dt><dd>{ac.when}</dd></> : null}
                            {ac.then ? <><dt className="font-medium text-zinc-500 dark:text-zinc-400">Then</dt><dd>{ac.then}</dd></> : null}
                          </dl>
                        ) : null}
                      </li>
                    ))}
                  </ol>
                </Block>

                {spec.data.body.behaviors.length ? (
                  <Block id="behaviours" title="Behaviours" note={String(spec.data.body.behaviors.length)}>
                    <ul className="panel divide-y divide-line text-sm dark:divide-line-dark">
                      {spec.data.body.behaviors.map((b) => (
                        <li key={b.id} className="flex gap-3 px-4 py-2.5 sm:px-5"><span className="w-14 shrink-0 font-mono text-xs leading-6 text-zinc-500 dark:text-zinc-400">{b.id}</span><span className="min-w-0">{b.ears}</span></li>
                      ))}
                    </ul>
                  </Block>
                ) : null}

                {spec.data.body.openQuestions.length || spec.data.body.nonGoals.length ? (
                  <div className="grid gap-8 md:grid-cols-2">
                    {spec.data.body.openQuestions.length ? (
                      <Block id="spec-open" title="Still open">
                        <ul className="list-disc space-y-1 pl-5 text-sm">{spec.data.body.openQuestions.map((q) => <li key={q.id}>{q.question}{q.blocking ? <span className="text-red-700 dark:text-red-400"> (blocks approval)</span> : null}</li>)}</ul>
                      </Block>
                    ) : null}
                    {spec.data.body.nonGoals.length ? (
                      <Block id="non-goals" title="Out of scope">
                        <ul className="list-disc space-y-1 pl-5 text-sm">{spec.data.body.nonGoals.map((g, i) => <li key={i}>{g}</li>)}</ul>
                      </Block>
                    ) : null}
                  </div>
                ) : null}

                {spec.data.amendments.length ? (
                  <Block id="amendments" title="Changes after approval">
                    <ol className="panel divide-y divide-line text-sm dark:divide-line-dark">{spec.data.amendments.map((a) => (
                      <li key={a.amendmentId} className="px-4 py-3 sm:px-5">
                        <p><Mono>{a.acId}</Mono> {a.kind === 'removed' ? 'removed' : 'changed'} in v{a.toVersion} <span className="muted">by {a.approvedBy}, <Time iso={a.createdAt} /></span></p>
                        <p className="muted mt-1 line-through">{a.beforeText}</p>
                        {a.afterText ? <p className="mt-0.5">{a.afterText}</p> : null}
                        <p className="muted mt-1 text-xs">Why: {a.reason}</p>
                      </li>
                    ))}</ol>
                  </Block>
                ) : null}

                {approver && spec.data.status === 'approved' ? (
                  <details className="panel max-w-2xl px-5 py-3">
                    <summary className="cursor-pointer text-sm font-medium select-none">Change an acceptance criterion</summary>
                    <div className="mt-3"><AmendForm specId={spec.data.specId} version={spec.data.version} acs={spec.data.body.acceptanceCriteria.map((a) => ({ acId: a.acId, statement: a.statement }))} /></div>
                  </details>
                ) : null}
              </>
            )}
        </div>
      ) : null}

      {/* ── Plan + architecture ── */}
      {tab === 'plan' ? (
        <div className="space-y-10">
          <Block id="plan" title="Plan" note={plan?.ok ? `for spec v${plan.data.specVersion}` : null}
            actions={<div className="flex items-center gap-2">
              <Link href={`/work/${enc}/graph`} className="btn-ghost !py-1 text-sm"><Network className="size-4" aria-hidden />Open graph</Link>
              {plan?.ok && !plan.data.approval && approver ? <ApprovePlanButton planId={plan.data.planId} profileHash={plan.data.profileHash} /> : null}
            </div>}>
            {!plan ? <p className="muted text-sm">No plan yet. The planner breaks the approved spec into tasks.</p> : !plan.ok ? <ErrorPanel error={plan.error} context="plans.get" /> : (
              <div className="space-y-3">
                <p className="text-sm">
                  {plan.data.approval
                    ? <span className="muted">Approved by {plan.data.approval.approvedBy}, <Time iso={plan.data.approval.approvedAt} /></span>
                    : <span className="text-amber-700 dark:text-amber-400">Waiting for approval before the agents start.</span>}
                </p>
                <div className="panel p-3"><DagView nodes={plan.data.descriptor.nodes} edges={plan.data.descriptor.edges} nodeStatus={plan.data.nodeStatus} /></div>
              </div>
            )}
          </Block>
          <Block id="architecture" title="Architecture">
            {arch ? <WorkItemArchitecture data={arch} workItemId={w.workItemId} projectId={w.projectId} canWrite={writer} /> : null}
          </Block>
        </div>
      ) : null}

      {tab === 'tasks' ? (
        <Block id="tasks" title="Agent tasks" note={w.tasks.length ? `${tasksDone} of ${w.tasks.length} done` : null}>
          <LiveTasks workItemId={w.workItemId} initial={w.tasks} canSteer={writer} />
        </Block>
      ) : null}

      {tab === 'result' ? (
        <div className="max-w-5xl">
          <ResultSection client={client} workItemId={w.workItemId} status={w.status} tasks={w.tasks} canWrite={writer} />
        </div>
      ) : null}

      {tab === 'quality' ? (
        <div className="max-w-5xl">
          <QaSection client={client} workItemId={w.workItemId} status={w.status} />
        </div>
      ) : null}
      </div>

      {/* ── Properties ── */}
      <aside aria-label="Properties" className="min-w-0 xl:sticky xl:top-0 xl:self-start xl:border-l xl:border-line xl:pl-6 dark:xl:border-line-dark">
        <PropSection title="Properties">
          <Prop label="Status"><span className="flex items-center gap-1.5"><StatusIcon status={w.status} className="size-3.5" />{STAGE_LABEL[w.status as WorkStatus] ?? humanize(w.status)}</span></Prop>
          <Prop label="Risk"><span className="flex items-center gap-1.5" title={`Set by ${humanize(w.riskDecidedBy).toLowerCase()}`}><RiskIcon tier={w.riskTier} />{riskLabel(w.riskTier)}</span></Prop>
          <Prop label="Priority">{w.priority ? PRIORITY_LABEL[w.priority as Priority] : <span className="faint">—</span>}</Prop>
          <Prop label="Kind"><span className="flex items-center gap-1.5"><Icon className="size-3.5 text-zinc-500" aria-hidden />{humanize(w.kind)}</span></Prop>
          <Prop label="Project"><Link href={`/projects/${encodeURIComponent(w.projectId)}`} className="truncate text-ink dark:text-zinc-100">{projectName}</Link></Prop>
          <Prop label="Parent">
            {w.backlog?.parent
              ? <Link href={`/backlog/${encodeURIComponent(w.backlog.parent.workItemId)}`} className="truncate text-ink dark:text-zinc-100" title={`${LEVEL_LABEL[w.backlog.parent.level as BacklogLevel] ?? w.backlog.parent.level}: ${w.backlog.parent.title}`}>{w.backlog.parent.title}</Link>
              : <Link href={`/backlog?projectId=${encodeURIComponent(w.projectId)}`} className="text-zinc-500 dark:text-zinc-400">Top-level story</Link>}
          </Prop>
          {w.valueScore !== null ? <Prop label="Value"><span className="tabular-nums">{w.valueScore}</span></Prop> : null}
          {w.backlog?.dependsOn.length ? <Prop label="Depends on">{w.backlog.dependsOn.length} item{w.backlog.dependsOn.length === 1 ? '' : 's'}</Prop> : null}
          <Prop label="Autonomy">{humanize(w.autonomy)}</Prop>
          <Prop label="Autopilot"><AutopilotToggle workItemId={w.workItemId} enabled={!!w.autopilot} by={w.autopilotBy ?? null} canWrite={writer && !terminal} /></Prop>
          {w.ambiguityScore !== null ? <Prop label="Ambiguity"><span className="tabular-nums">{w.ambiguityScore.toFixed(2)}</span></Prop> : null}
          <Prop label="Tasks">
            {w.tasks.length ? <Link href={tabHref('tasks')} className="flex items-center gap-1.5 text-ink no-underline dark:text-zinc-100"><ProgressRing done={tasksDone} total={w.tasks.length} /><span className="tabular-nums">{tasksDone}/{w.tasks.length}</span></Link> : <span className="faint">—</span>}
          </Prop>
          <Prop label="Created"><span title={`by ${w.createdBy}`}><Time iso={w.createdAt} /></span></Prop>
          <Prop label="ID"><span className="truncate font-mono text-caption select-all" title={w.workItemId}>{w.workItemId}</span></Prop>
        </PropSection>

        <PropSection title="Related">
          <RelatedLink href={`/work/${enc}/deliverables`} icon={Layers}>SDLC deliverables</RelatedLink>
          <RelatedLink href={`/traceability/${enc}`} icon={Network}>Traceability &amp; impact</RelatedLink>
          <RelatedLink href={`/evidence?workItemId=${enc}`} icon={ShieldCheck}>Evidence</RelatedLink>
          <RelatedLink href={`/analytics?scope=${encodeURIComponent(`work_item:${w.workItemId}`)}`} icon={LineChart}>Delivery metrics</RelatedLink>
        </PropSection>
      </aside>
      </div>
    </>
  );
}

/** Page section: heading row (title, short note, actions) over plain content. */
function Block({ id, title, note, actions, children }: { id: string; title: string; note?: string | null; actions?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`h-${id}`} className="scroll-mt-6">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 id={`h-${id}`} className="flex items-baseline gap-2 text-body font-semibold">{title}{note ? <span className="muted text-caption font-normal">{note}</span> : null}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** Properties panel section: caption header over a compact two-column property grid. */
function PropSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mb-5 border-b border-line pb-4 last:border-b-0 dark:border-line-dark">
      <h2 className="mb-1.5 px-2 text-caption font-medium text-zinc-500 dark:text-zinc-400">{title}</h2>
      <dl className="space-y-px">{children}</dl>
    </section>
  );
}

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid min-h-8 grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-x-2 rounded-md px-2 text-label transition-colors hover:bg-hover dark:hover:bg-hover-dark">
      <dt className="truncate text-zinc-500 dark:text-zinc-400">{label}</dt>
      <dd className="flex min-w-0 items-center py-1">{children}</dd>
    </div>
  );
}

function RelatedLink({ href, icon: I, children }: { href: string; icon: LucideIcon; children: ReactNode }) {
  return (
    <Link href={href} className="flex min-h-8 items-center gap-2 rounded-md px-2 text-label text-zinc-700 no-underline hover:bg-hover hover:text-ink hover:no-underline dark:text-zinc-300 dark:hover:bg-hover-dark dark:hover:text-white">
      <I className="size-3.5 shrink-0 text-zinc-400" aria-hidden />{children}
    </Link>
  );
}
