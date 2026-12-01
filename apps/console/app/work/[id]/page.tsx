import Link from 'next/link';
import { notFound } from 'next/navigation';
import { WorkItemArchitecture } from '@/components/architecture/work-item-architecture';
import { DagView } from '@/components/dag-view';
import { StatusTimeline } from '@/components/status-timeline';
import { Badge, Empty, ErrorPanel, KeyValues, Level, Mono, PageHeader, Section, TableWrap, Time } from '@/components/ui';
import { WorkItemActions } from '@/components/work/actions';
import { WorkItemAutoRefresh } from '@/components/work/auto-refresh';
import { LiveTasks } from '@/components/work/live-tasks';
import { QuestionCard } from '@/components/work/question-card';
import { AmendForm, ApprovePlanButton, ApproveSpecButton } from '@/components/work/spec-actions';
import { canApprove, canWrite } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { first, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';
import { TERMINAL } from '@/lib/timeline';
import { questionsSignature } from '@/lib/work';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Work item' };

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
  const requestedV = Number(first(sp.v));
  const version = w.spec ? (Number.isInteger(requestedV) && requestedV > 0 ? requestedV : w.spec.currentVersion) : null;
  const [questions, spec, plan] = await Promise.all([
    settle(client.workItems.questions.query({ id })),
    w.spec && version ? settle(client.specs.version.query({ specId: w.spec.specId, version })) : Promise.resolve(null),
    w.planId ? settle(client.plans.get.query({ id: w.planId })) : Promise.resolve(null),
  ]);
  // project-scoped role bindings count on this work item's project (platform hasProjectRole)
  const writer = canWrite(session, w.projectId); const approver = canApprove(session, w.projectId);
  const arch = await settle(client.architecture.forWorkItem.query({ workItemId: id }));

  return (
    <>
      <PageHeader
        title={w.title}
        subtitle={<><Mono>{w.workItemId}</Mono> · {humanize(w.kind)} · project <Mono>{w.projectId}</Mono></>}
        actions={writer ? <WorkItemActions workItemId={w.workItemId} terminal={TERMINAL.has(w.status)} /> : null}
      />
      <WorkItemAutoRefresh workItemId={w.workItemId} status={w.status} active={!TERMINAL.has(w.status)}
        questionsSignature={questions.ok ? questionsSignature(questions.data.items) : ''} />
      <div className="space-y-6">
        <Section id="h-status" title="Status">
          <div className="mb-4 flex flex-wrap items-center gap-3 text-sm">
            <Badge value={w.status} />
            <span>Risk <Level value={w.riskTier} /> <span className="muted">({w.riskDecidedBy})</span></span>
            <span>Autonomy <Level value={w.autonomy} /></span>
            <span>Ambiguity {w.ambiguityScore === null ? '-' : w.ambiguityScore.toFixed(2)}</span>
            <span className="muted">created <Time iso={w.createdAt} /> by {w.createdBy}</span>
            <Link href={`/evidence?workItemId=${encodeURIComponent(w.workItemId)}`}>Traceability & evidence →</Link>
            <Link href={`/analytics?scope=${encodeURIComponent(`work_item:${w.workItemId}`)}`}>KPIs →</Link>
          </div>
          <StatusTimeline transitions={w.timeline} current={w.status} />
          {w.description ? <details className="mt-4"><summary className="cursor-pointer text-sm">Description</summary><p className="mt-2 whitespace-pre-wrap text-sm">{w.description}</p></details> : null}
        </Section>

        <Section id="h-q" title="Clarification questions">
          {!questions.ok ? <ErrorPanel error={questions.error} /> : questions.data.items.length === 0 ? <Empty>No questions.</Empty> : (
            <div className="grid gap-3 lg:grid-cols-2">{questions.data.items.map((q) => <QuestionCard key={q.questionId} q={q} canAnswer={writer} />)}</div>
          )}
        </Section>

        <Section id="h-spec" title="Specification">
          {!w.spec ? <Empty>No platform-held spec yet. Specs drafted by the AI service are checked through G1 (spec replay evidence).</Empty> : (
            <div className="space-y-4">
              <nav aria-label="Spec versions" className="flex flex-wrap gap-2">
                {w.spec.versions.map((v) => (
                  <Link key={v.version} href={`/work/${encodeURIComponent(id)}?v=${v.version}`} aria-current={v.version === version ? 'page' : undefined}
                    className={`rounded-full border px-2.5 py-1 text-sm text-ink no-underline hover:no-underline dark:text-zinc-100 ${v.version === version ? 'border-transparent bg-hover font-medium dark:bg-hover-dark' : 'border-line hover:bg-sidebar dark:border-line-dark dark:hover:bg-sidebar-dark'}`}>
                    v{v.version} <Badge value={v.status} />
                  </Link>
                ))}
                <span className="muted self-center text-xs">mode {humanize(w.spec.lifecycleMode)}</span>
              </nav>
              {!spec ? null : !spec.ok ? <ErrorPanel error={spec.error} context="specs.version" /> : (
                <div className="space-y-4">
                  <KeyValues items={[
                    ['Version', <span key="v">v{spec.data.version} <Badge value={spec.data.status} /></span>],
                    ['Content hash', <Mono key="h">{spec.data.contentHash}</Mono>],
                    ['Replay score', spec.data.replayScore === null ? '-' : spec.data.replayScore.toFixed(2)],
                    ['Approved', spec.data.approvedBy ? <span key="a">{spec.data.approvedBy} · <Time iso={spec.data.approvedAt} /></span> : '-'],
                    ['Goal', spec.data.body.goal],
                  ]} />
                  {approver && (spec.data.status === 'draft' || spec.data.status === 'in_review') ? <ApproveSpecButton specId={spec.data.specId} version={spec.data.version} /> : null}
                  <div>
                    <h3 className="mb-2">Acceptance criteria</h3>
                    <TableWrap label="Acceptance criteria">
                      <table className="tbl">
                        <thead><tr><th scope="col">AC</th><th scope="col">Statement</th><th scope="col">Methods</th><th scope="col">Min proof</th></tr></thead>
                        <tbody>{spec.data.body.acceptanceCriteria.map((ac) => (
                          <tr key={ac.acId}>
                            <td className="mono">{ac.acId}</td>
                            <td>{ac.statement}{ac.given || ac.when || ac.then ? <div className="muted text-xs">Given {ac.given ?? '…'} · When {ac.when ?? '…'} · Then {ac.then ?? '…'}</div> : null}</td>
                            <td className="text-xs">{ac.verificationMethods.join(', ')}</td>
                            <td><Level value={ac.minProofLevel} /></td>
                          </tr>
                        ))}</tbody>
                      </table>
                    </TableWrap>
                  </div>
                  {spec.data.body.behaviors.length ? <div><h3 className="mb-1">Behaviours (EARS)</h3><ul className="list-disc pl-5 text-sm">{spec.data.body.behaviors.map((b) => <li key={b.id}><span className="mono">{b.id}</span> {b.ears}</li>)}</ul></div> : null}
                  {spec.data.body.openQuestions.length ? <div><h3 className="mb-1">Open questions</h3><ul className="list-disc pl-5 text-sm">{spec.data.body.openQuestions.map((q) => <li key={q.id}>{q.question} {q.blocking ? <Badge value="blocking" tone="bad" /> : null}</li>)}</ul></div> : null}
                  {spec.data.body.nonGoals.length ? <div><h3 className="mb-1">Non-goals</h3><ul className="list-disc pl-5 text-sm">{spec.data.body.nonGoals.map((g, i) => <li key={i}>{g}</li>)}</ul></div> : null}
                  <div className="grid gap-4 lg:grid-cols-2">
                    <div>
                      <h3 className="mb-2">Amendments</h3>
                      {spec.data.amendments.length === 0 ? <Empty>No amendments touch this version.</Empty> : (
                        <ol className="space-y-2 text-sm">{spec.data.amendments.map((a) => (
                          <li key={a.amendmentId} className="rounded-md border border-line p-2 dark:border-line-dark">
                            <p><span className="mono">{a.acId}</span> {a.kind} · v{a.fromVersion} → v{a.toVersion} · {a.approvedBy} · <Time iso={a.createdAt} /></p>
                            <p className="muted text-xs line-through">{a.beforeText}</p>
                            <p className="text-xs">{a.afterText || '(removed)'}</p>
                            <p className="muted text-xs">Reason: {a.reason}</p>
                          </li>
                        ))}</ol>
                      )}
                    </div>
                    {approver && spec.data.status === 'approved' ? (
                      <div><h3 className="mb-2">Amend an AC</h3><AmendForm specId={spec.data.specId} version={spec.data.version} acs={spec.data.body.acceptanceCriteria.map((a) => ({ acId: a.acId, statement: a.statement }))} /></div>
                    ) : null}
                  </div>
                </div>
              )}
            </div>
          )}
        </Section>

        <Section id="h-plan" title="Plan" actions={plan?.ok && !plan.data.approval && approver ? <ApprovePlanButton planId={plan.data.planId} profileHash={plan.data.profileHash} /> : null}>
          {!plan ? <Empty>No plan yet.</Empty> : !plan.ok ? <ErrorPanel error={plan.error} context="plans.get" /> : (
            <div className="space-y-3">
              <p className="text-sm"><Badge value={plan.data.status} /> · spec v{plan.data.specVersion} · profile <Mono>{plan.data.profileHash.slice(0, 16)}…</Mono> · {plan.data.approval ? <>approved by {plan.data.approval.approvedBy} <Time iso={plan.data.approval.approvedAt} /></> : <Badge value="awaiting_approval" label="Not approved" />}</p>
              <DagView nodes={plan.data.descriptor.nodes} edges={plan.data.descriptor.edges} nodeStatus={plan.data.nodeStatus} />
            </div>
          )}
        </Section>

        <Section id="h-arch" title="Architecture">
          <WorkItemArchitecture data={arch} workItemId={w.workItemId} projectId={w.projectId} canWrite={writer} />
        </Section>

        <Section id="h-tasks" title={`Tasks (${w.tasks.length})`}>
          <LiveTasks workItemId={w.workItemId} initial={w.tasks} canSteer={writer} />
        </Section>
      </div>
    </>
  );
}
