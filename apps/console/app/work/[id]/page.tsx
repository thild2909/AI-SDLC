import { Bug, FlaskConical, Network, PackagePlus, Repeat2, Siren, Wrench, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { WorkItemArchitecture } from '@/components/architecture/work-item-architecture';
import { AttachmentsPanel } from '@/components/backlog/attachments-panel';
import { DagView } from '@/components/dag-view';
import { Markdown } from '@/components/markdown';
import { BackLink, ErrorPanel, Mono, PageHeader, TableWrap, Time } from '@/components/ui';
import { WorkItemActions } from '@/components/work/actions';
import { ApprovalDetails } from '@/components/work/approval-details';
import { AutopilotToggle } from '@/components/work/autopilot-toggle';
import { WorkItemAutoRefresh } from '@/components/work/auto-refresh';
import { LifecycleRail } from '@/components/work/lifecycle-rail';
import { LiveTasks } from '@/components/work/live-tasks';
import { QuestionCard } from '@/components/work/question-card';
import { AmendForm, ApprovePlanButton, ApproveSpecButton } from '@/components/work/spec-actions';
import { requesterMayApprove } from '@/lib/approval-rules';
import { LEVEL_LABEL, PRIORITY_LABEL, type Level, type Priority } from '@/lib/backlog';
import { canApprove, canWrite } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { formatDateTime, humanize } from '@/lib/format';
import { first, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';
import { TERMINAL } from '@/lib/timeline';
import { STAGE_LABEL, nowState, questionsSignature, type NowTone, type WorkStatus } from '@/lib/work';
import { QaSection } from './qa-section';
import { ResultSection } from './result-section';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Work item' };

const KIND_ICON: Record<string, LucideIcon> = { feature: PackagePlus, bug: Bug, refactor: Repeat2, chore: Wrench, spike: FlaskConical, incident: Siren };
const NOW_TONE: Record<NowTone, string> = {
  person: 'border-l-amber-500 dark:border-l-amber-400',
  agents: 'border-l-brand-600 dark:border-l-brand-400',
  done: 'border-l-emerald-600 dark:border-l-emerald-400',
  stopped: 'border-l-zinc-400 dark:border-l-zinc-500',
};
const RISK_TEXT: Record<string, string> = { T2: 'text-amber-700 dark:text-amber-400', T3: 'text-red-700 dark:text-red-400', T4: 'font-semibold text-red-700 dark:text-red-400' };
const SPEC_STATUS: Record<string, string> = { draft: 'draft', in_review: 'in review', approved: 'approved', superseded: 'superseded', rejected: 'rejected' };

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
  const requestedV = Number(first(sp.v));
  const version = w.spec ? (Number.isInteger(requestedV) && requestedV > 0 ? requestedV : w.spec.currentVersion) : null;
  const [questions, spec, plan, inbox, project, arch] = await Promise.all([
    settle(client.workItems.questions.query({ id })),
    w.spec && version ? settle(client.specs.version.query({ specId: w.spec.specId, version })) : Promise.resolve(null),
    w.planId ? settle(client.plans.get.query({ id: w.planId })) : Promise.resolve(null),
    TERMINAL.has(w.status) ? Promise.resolve(null) : settle(client.inbox.list.query({ status: 'open', limit: 100 })),
    settle(client.projects.get.query({ id: w.projectId })),
    settle(client.architecture.forWorkItem.query({ workItemId: id })),
  ]);
  // what this work item is waiting for right now (open inbox items targeting it)
  const waiting = inbox?.ok ? inbox.data.items.filter((i) => i.workItemId === w.workItemId) : [];
  const me = session?.principalId ?? session?.subject ?? null;
  // project-scoped role bindings count on this work item's project (platform hasProjectRole)
  const writer = canWrite(session, w.projectId); const approver = canApprove(session, w.projectId);
  const terminal = TERMINAL.has(w.status);

  const qs = questions.ok ? questions.data.items : [];
  const openQs = qs.filter((q) => q.status === 'open');
  const closedQs = qs.filter((q) => q.status !== 'open');
  const now = nowState({
    status: w.status, waitingOnPeople: waiting.length, openQuestions: openQs.length, blockingQuestions: openQs.filter((q) => q.blocking).length,
    tasks: w.tasks, lastReason: w.timeline.at(-1)?.reason ?? null,
  });
  const projectName = project.ok ? project.data.name : w.projectId;
  const Icon = KIND_ICON[w.kind] ?? PackagePlus;
  const [lead, ...rest] = w.description.trim().split(/\n\s*\n/);
  const tasksDone = w.tasks.filter((t) => t.status === 'completed').length;

  const outline: Array<{ href: string; label: string; state: ReactNode }> = [
    { href: '#questions', label: 'Questions', state: !questions.ok ? 'unavailable' : qs.length === 0 ? 'none' : openQs.length ? <span className="text-amber-700 dark:text-amber-400">{openQs.length} open</span> : `${qs.length} answered` },
    { href: '#spec', label: 'Specification', state: !w.spec ? 'not drafted' : `v${w.spec.currentVersion}, ${SPEC_STATUS[w.spec.versions.find((v) => v.version === w.spec!.currentVersion)?.status ?? ''] ?? 'draft'}` },
    { href: '#plan', label: 'Plan', state: !plan ? 'not planned' : !plan.ok ? 'unavailable' : plan.data.approval ? 'approved' : <span className="text-amber-700 dark:text-amber-400">needs approval</span> },
    { href: '#architecture', label: 'Architecture', state: '' },
    { href: '#tasks', label: 'Tasks', state: w.tasks.length ? `${tasksDone} of ${w.tasks.length} done` : 'none yet' },
    { href: '#result', label: 'Result', state: w.status === 'done' ? 'delivered' : '' },
    { href: '#quality', label: 'Quality', state: w.status === 'verifying' ? <span className="text-amber-700 dark:text-amber-400">in QA</span> : '' },
  ];

  return (
    <>
      <WorkItemAutoRefresh workItemId={w.workItemId} status={w.status} active={!terminal}
        questionsSignature={questions.ok ? questionsSignature(questions.data.items) : ''} />

      <BackLink href="/work" label="Work items" trail={[{ href: `/work?projectId=${encodeURIComponent(w.projectId)}`, label: projectName }]} />

      <header className="mb-6 flex flex-wrap items-start justify-between gap-x-8 gap-y-4">
        <div className="min-w-0 max-w-3xl">
          <p className="mb-2.5 flex flex-wrap items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
            <span className="inline-flex items-center gap-1.5 rounded-md bg-zinc-100 px-2 py-0.5 font-medium text-zinc-700 dark:bg-hover-dark dark:text-zinc-200"><Icon className="size-3.5" strokeWidth={2} aria-hidden />{humanize(w.kind)}</span>
            <Link href={`/traceability/${encodeURIComponent(w.workItemId)}`} className="inline-flex items-center gap-1"><Network className="size-3.5" aria-hidden />Traceability</Link>
            <Link href={`/traceability/${encodeURIComponent(w.workItemId)}#impact`}>Impact</Link>
            <Link href={`/traceability/${encodeURIComponent(w.workItemId)}#design-code`}>Design → code</Link>
          </p>
          <h1 className="text-[24px] leading-tight text-balance sm:text-[28px]">{w.title}</h1>
          {lead ? <p className="mt-3 max-w-[68ch] text-[15px] leading-7 text-zinc-700 dark:text-zinc-300">{lead}</p> : null}
          {rest.length ? (
            <details className="mt-2 max-w-[68ch] text-[15px] leading-7 text-zinc-700 dark:text-zinc-300">
              <summary className="muted cursor-pointer text-sm select-none">Full description</summary>
              <div className="prose-chat mt-2"><Markdown text={rest.join('\n\n')} /></div>
            </details>
          ) : null}
        </div>
        {writer ? <WorkItemActions workItemId={w.workItemId} terminal={terminal} status={w.status} /> : null}
      </header>

      <LifecycleRail transitions={w.timeline} current={w.status} />

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_17rem] lg:gap-10">
        <div className="min-w-0 space-y-12">
          {/* ── Now ── */}
          <section aria-labelledby="h-now" className={`panel border-l-[3px] px-5 py-4 ${NOW_TONE[now.tone]}`}>
            <h2 id="h-now" className="text-[17px] leading-7">{now.headline}</h2>
            {now.detail ? <p className="muted mt-1 text-sm">{now.detail}</p> : null}
            {waiting.length ? (
              <ul className="mt-4 space-y-5 border-t border-line pt-4 dark:border-line-dark">
                {waiting.map((i) => {
                  const mine = i.kind === 'approval' && me !== null && i.approval.requestedBy.endsWith(`:${me}`);
                  const mayApprove = i.kind === 'approval' && approver && (!mine || requesterMayApprove(i.approval.action, i.package.riskTier));
                  const title = i.kind === 'approval' && i.approval.action.startsWith('spec:') ? 'Approve the specification'
                    : i.kind === 'approval' && i.approval.action.startsWith('plan:') ? 'Approve the plan' : i.title;
                  return (
                    <li key={i.inboxItemId} className="text-sm">
                      <p className="font-medium">{title}</p>
                      <p className="muted mt-0.5">Waiting since <Time iso={i.createdAt} />{i.slaDueAt ? <>, due <Time iso={i.slaDueAt} /></> : null}.</p>
                      <p className="mt-1">
                        {i.kind === 'approval' ? (mayApprove
                          ? <>Requested by {i.approval.requestedBy}. Review the draft below, then <Link href="/inbox?kind=approval">approve or reject it in the inbox</Link>.</>
                          : mine ? `You requested this ${i.package.riskTier ?? ''} change, so someone else must approve it.`
                            : 'Needs someone with the approver, lead or admin role.')
                          : i.kind === 'question' ? <>Answer it below or in the <Link href="/inbox">inbox</Link>.</>
                            : <>The agents gave up on a step. Choose retry or cancel in the <Link href="/inbox">inbox</Link>.</>}
                      </p>
                      {i.kind === 'approval' ? <div className="mt-2"><ApprovalDetails details={i.package.details} /></div> : null}
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </section>

          {/* ── Requirement sources (backlog attachments) ── */}
          {w.backlog ? (
            <Block id="sources" title="Requirement sources" note={w.backlog.attachments.length ? `${w.backlog.attachments.length} attached` : null}>
              <AttachmentsPanel workItemId={w.workItemId} attachments={w.backlog.attachments} canWrite={writer && !terminal}
                hint={w.status === 'intake' ? 'Their text is given to the agents with the description when the story is submitted.' : 'The agents already received this story: sources added now are used on the next rework.'} />
            </Block>
          ) : null}

          {/* ── Questions ── */}
          <Block id="questions" title="Questions from the agents" note={qs.length ? `${openQs.length} open, ${closedQs.length} answered` : null}>
            {!questions.ok ? <ErrorPanel error={questions.error} /> : qs.length === 0 ? <p className="muted text-sm">The agents have not needed to ask anything.</p> : (
              <div className="space-y-4">
                {openQs.length ? <div className="grid gap-3 xl:grid-cols-2">{openQs.map((q) => <QuestionCard key={q.questionId} q={q} canAnswer={writer} />)}</div> : null}
                {closedQs.length ? (
                  <details open={!openQs.length}>
                    <summary className="muted cursor-pointer text-sm select-none">{closedQs.length} answered question{closedQs.length === 1 ? '' : 's'}</summary>
                    <div className="mt-3 grid gap-3 xl:grid-cols-2">{closedQs.map((q) => <QuestionCard key={q.questionId} q={q} canAnswer={writer} />)}</div>
                  </details>
                ) : null}
              </div>
            )}
          </Block>

          {/* ── Specification ── */}
          <Block id="spec" title="Specification" note={w.spec ? `${humanize(w.spec.lifecycleMode)} mode` : null}
            actions={w.spec && w.spec.versions.length > 1 ? (
              <nav aria-label="Spec versions" className="flex gap-1 text-sm">
                {w.spec.versions.map((v) => (
                  <Link key={v.version} href={`/work/${encodeURIComponent(id)}?v=${v.version}#spec`} aria-current={v.version === version ? 'page' : undefined} title={SPEC_STATUS[v.status] ?? v.status}
                    className="pill !px-2.5 !py-1">v{v.version}</Link>
                ))}
              </nav>
            ) : null}>
            {!w.spec ? <p className="muted text-sm">No specification yet. The agents draft one after the questions are answered.</p>
              : !spec ? null : !spec.ok ? <ErrorPanel error={spec.error} context="specs.version" /> : (
                <div className="space-y-8">
                  <div>
                    <p className="text-sm text-zinc-500 dark:text-zinc-400">
                      Version {spec.data.version}, {SPEC_STATUS[spec.data.status] ?? spec.data.status}
                      {spec.data.approvedBy ? <>, approved by {spec.data.approvedBy} on {formatDateTime(spec.data.approvedAt)}</> : null}.
                    </p>
                    <p className="mt-2 max-w-[68ch] text-[17px] leading-8">{spec.data.body.goal}</p>
                    {approver && (spec.data.status === 'draft' || spec.data.status === 'in_review') ? <div className="mt-4"><ApproveSpecButton specId={spec.data.specId} version={spec.data.version} /></div> : null}
                  </div>

                  <div>
                    <h3 className="mb-3">Acceptance criteria</h3>
                    <ol className="panel divide-y divide-line overflow-hidden dark:divide-line-dark">
                      {spec.data.body.acceptanceCriteria.map((ac) => (
                        <li key={ac.acId} className="grid gap-x-4 gap-y-1 px-4 py-3 text-sm sm:grid-cols-[4.5rem_minmax(0,1fr)_11rem]">
                          <span className="w-fit self-start rounded bg-zinc-100 px-1.5 font-mono text-xs leading-5 text-zinc-600 dark:bg-hover-dark dark:text-zinc-300">{ac.acId}</span>
                          <div className="min-w-0">
                            <p>{ac.statement}</p>
                            {ac.given || ac.when || ac.then ? (
                              <dl className="mt-1.5 grid grid-cols-[3.25rem_minmax(0,1fr)] gap-x-2 text-[13px] text-zinc-600 dark:text-zinc-400">
                                {ac.given ? <><dt className="text-zinc-400 dark:text-zinc-500">Given</dt><dd>{ac.given}</dd></> : null}
                                {ac.when ? <><dt className="text-zinc-400 dark:text-zinc-500">When</dt><dd>{ac.when}</dd></> : null}
                                {ac.then ? <><dt className="text-zinc-400 dark:text-zinc-500">Then</dt><dd>{ac.then}</dd></> : null}
                              </dl>
                            ) : null}
                          </div>
                          <p className="text-[13px] text-zinc-500 dark:text-zinc-400">
                            {ac.verificationMethods.map(humanize).join(', ')}
                            <span className="block">proof level {ac.minProofLevel}</span>
                          </p>
                        </li>
                      ))}
                    </ol>
                  </div>

                  {spec.data.body.behaviors.length || spec.data.body.openQuestions.length || spec.data.body.nonGoals.length ? (
                    <div className="grid gap-8 md:grid-cols-2">
                      {spec.data.body.behaviors.length ? (
                        <div className="md:col-span-2"><h3 className="mb-2">Behaviours</h3>
                          <ul className="space-y-1.5 text-sm">{spec.data.body.behaviors.map((b) => <li key={b.id} className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-4"><span className="font-mono text-xs text-zinc-500 dark:text-zinc-400">{b.id}</span><span>{b.ears}</span></li>)}</ul>
                        </div>
                      ) : null}
                      {spec.data.body.openQuestions.length ? (
                        <div><h3 className="mb-2">Still open in the spec</h3>
                          <ul className="list-disc space-y-1 pl-5 text-sm">{spec.data.body.openQuestions.map((q) => <li key={q.id}>{q.question}{q.blocking ? <span className="text-red-700 dark:text-red-400"> (blocks approval)</span> : null}</li>)}</ul>
                        </div>
                      ) : null}
                      {spec.data.body.nonGoals.length ? (
                        <div><h3 className="mb-2">Out of scope</h3>
                          <ul className="list-disc space-y-1 pl-5 text-sm">{spec.data.body.nonGoals.map((g, i) => <li key={i}>{g}</li>)}</ul>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {spec.data.amendments.length || (approver && spec.data.status === 'approved') ? (
                    <div className="grid gap-8 lg:grid-cols-2">
                      {spec.data.amendments.length ? (
                        <div><h3 className="mb-2">Changes after approval</h3>
                          <ol className="space-y-4 text-sm">{spec.data.amendments.map((a) => (
                            <li key={a.amendmentId}>
                              <p><span className="font-mono text-xs">{a.acId}</span> {a.kind === 'removed' ? 'removed' : 'changed'} in v{a.toVersion} by {a.approvedBy}, <Time iso={a.createdAt} /></p>
                              <p className="muted mt-1 line-through">{a.beforeText}</p>
                              {a.afterText ? <p className="mt-0.5">{a.afterText}</p> : null}
                              <p className="muted mt-1 text-xs">Why: {a.reason}</p>
                            </li>
                          ))}</ol>
                        </div>
                      ) : null}
                      {approver && spec.data.status === 'approved' ? (
                        <div><h3 className="mb-2">Change an acceptance criterion</h3><AmendForm specId={spec.data.specId} version={spec.data.version} acs={spec.data.body.acceptanceCriteria.map((a) => ({ acId: a.acId, statement: a.statement }))} /></div>
                      ) : null}
                    </div>
                  ) : null}

                  <p className="text-xs text-zinc-400 dark:text-zinc-500">
                    Content hash <span className="font-mono">{spec.data.contentHash.slice(0, 16)}</span>
                    {spec.data.replayScore !== null ? <>, replay score {spec.data.replayScore.toFixed(2)}</> : null}
                  </p>
                </div>
              )}
          </Block>

          {/* ── Plan ── */}
          <Block id="plan" title="Plan"
            note={plan?.ok ? `For spec v${plan.data.specVersion}` : null}
            actions={<div className="flex items-center gap-2">
              <Link href={`/work/${encodeURIComponent(w.workItemId)}/graph`} className="btn-ghost inline-flex items-center gap-1.5 !py-1 text-sm"><Network className="size-4" aria-hidden />Open graph</Link>
              {plan?.ok && !plan.data.approval && approver ? <ApprovePlanButton planId={plan.data.planId} profileHash={plan.data.profileHash} /> : null}
            </div>}>
            {!plan ? <p className="muted text-sm">No plan yet. The planner agent breaks the approved spec into tasks.</p> : !plan.ok ? <ErrorPanel error={plan.error} context="plans.get" /> : (
              <div className="space-y-3">
                <p className="text-sm">
                  {plan.data.approval
                    ? <>Approved by {plan.data.approval.approvedBy}, <Time iso={plan.data.approval.approvedAt} />.</>
                    : <span className="text-amber-700 dark:text-amber-400">Not approved yet: the agents wait for approval before they start.</span>}
                  <span className="muted"> Policy profile <span className="font-mono text-xs">{plan.data.profileHash.slice(0, 12)}</span>.</span>
                </p>
                <DagView nodes={plan.data.descriptor.nodes} edges={plan.data.descriptor.edges} nodeStatus={plan.data.nodeStatus} />
              </div>
            )}
          </Block>

          {/* ── Architecture ── */}
          <Block id="architecture" title="Architecture">
            <WorkItemArchitecture data={arch} workItemId={w.workItemId} projectId={w.projectId} canWrite={writer} />
          </Block>

          {/* ── Tasks ── */}
          <Block id="tasks" title="Agent tasks" note={w.tasks.length ? `${tasksDone} of ${w.tasks.length} done` : null}>
            <LiveTasks workItemId={w.workItemId} initial={w.tasks} canSteer={writer} />
          </Block>

          {/* ── Result ── */}
          <Block id="result" title="Result" note={w.status === 'done' ? 'what the agents delivered' : null}>
            <ResultSection client={client} workItemId={w.workItemId} status={w.status} tasks={w.tasks} canWrite={writer} />
          </Block>

          {/* ── Quality (QA report, bug reports, QA sign-off) ── */}
          <Block id="quality" title="Quality" note="QA report of the integrated result">
            <QaSection client={client} workItemId={w.workItemId} status={w.status} />
          </Block>
        </div>

        {/* ── Facts + outline ── */}
        <aside className="order-first space-y-6 text-sm lg:order-none lg:sticky lg:top-8 lg:self-start">
          <dl className="panel grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-2.5 p-4">
            <dt className="muted">Stage</dt><dd>{STAGE_LABEL[w.status as WorkStatus] ?? humanize(w.status)}</dd>
            <dt className="muted">Risk</dt>
            <dd><span className={RISK_TEXT[w.riskTier] ?? ''}>{w.riskTier}</span> <span className="muted">set by {humanize(w.riskDecidedBy).toLowerCase()}</span></dd>
            <dt className="muted">Autonomy</dt><dd>{w.autonomy}</dd>
            <dt className="muted">Autopilot</dt><dd><AutopilotToggle workItemId={w.workItemId} enabled={!!w.autopilot} by={w.autopilotBy ?? null} canWrite={writer && !TERMINAL.has(w.status)} /></dd>
            <dt className="muted">Ambiguity</dt><dd className="tabular-nums">{w.ambiguityScore === null ? <span className="muted">not scored</span> : w.ambiguityScore.toFixed(2)}</dd>
            <dt className="muted">Project</dt><dd className="truncate"><Link href={`/projects/${encodeURIComponent(w.projectId)}`}>{projectName}</Link></dd>
            <dt className="muted">Backlog</dt>
            <dd className="truncate">
              {w.backlog?.parent ? <Link href={`/backlog/${encodeURIComponent(w.backlog.parent.workItemId)}`} title={`${LEVEL_LABEL[w.backlog.parent.level as Level] ?? w.backlog.parent.level}: ${w.backlog.parent.title}`}>{w.backlog.parent.title}</Link> : <Link href={`/backlog?projectId=${encodeURIComponent(w.projectId)}`}>top-level story</Link>}
              <span className="muted block">{w.priority ? `${PRIORITY_LABEL[w.priority as Priority]} priority` : 'not prioritised'}{w.valueScore !== null ? `, value ${w.valueScore}` : ''}{w.backlog?.dependsOn.length ? `, ${w.backlog.dependsOn.length} dependenc${w.backlog.dependsOn.length === 1 ? 'y' : 'ies'}` : ''}</span>
            </dd>
            <dt className="muted">Created</dt><dd><Time iso={w.createdAt} /><span className="muted block truncate">by {w.createdBy}</span></dd>
            <dt className="muted">ID</dt><dd className="font-mono text-xs break-all select-all">{w.workItemId}</dd>
          </dl>

          <nav aria-label="On this page" className="hidden lg:block">
            <p className="eyebrow mb-2 px-2">On this page</p>
            <ul className="space-y-px border-l border-line dark:border-line-dark">
              {outline.map((o) => (
                <li key={o.href}>
                  <a href={o.href} className="-ml-px flex items-baseline justify-between gap-3 border-l-2 border-transparent px-3 py-1 text-ink no-underline hover:border-zinc-400 hover:bg-hover/60 hover:no-underline dark:text-zinc-100 dark:hover:border-zinc-500 dark:hover:bg-hover-dark">
                    <span>{o.label}</span><span className="muted truncate text-xs">{o.state}</span>
                  </a>
                </li>
              ))}
            </ul>
          </nav>

          <ul className="space-y-1.5 border-t border-line px-2 pt-4 dark:border-line-dark">
            <li><Link href={`/evidence?workItemId=${encodeURIComponent(w.workItemId)}`}>Evidence and traceability</Link></li>
            <li><Link href={`/analytics?scope=${encodeURIComponent(`work_item:${w.workItemId}`)}`}>Delivery metrics</Link></li>
          </ul>
        </aside>
      </div>
    </>
  );
}

/** Page section: heading row (title, short status note, actions) over plain content — no card chrome. */
function Block({ id, title, note, actions, children }: { id: string; title: string; note?: string | null; actions?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`h-${id}`} className="scroll-mt-6">
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2 border-b border-line pb-2.5 dark:border-line-dark">
        <h2 id={`h-${id}`} className="text-[17px] leading-7">{title}{note ? <span className="muted ml-2 font-sans text-sm font-normal">{note}</span> : null}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}
