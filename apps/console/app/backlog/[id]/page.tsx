import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { AttachmentsPanel } from '@/components/backlog/attachments-panel';
import { DecompositionPanel, type DecompositionView } from '@/components/backlog/decomposition-panel';
import { BacklogItemEditor } from '@/components/backlog/item-editor';
import { Markdown } from '@/components/markdown';
import { BackLink, Badge, ErrorPanel, Mono, PageHeader } from '@/components/ui';
import { canWrite } from '@/lib/auth';
import { LEVEL_LABEL, PRIORITY_LABEL, ROLLUP_LABEL, comparePriority, flattenTree, storiesOf, type Level, type Priority } from '@/lib/backlog';
import { settle } from '@/lib/errors';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';
import { STAGE_LABEL, type WorkStatus } from '@/lib/work';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'PRD' };

/** Stories whose spec / questions are loaded for the PRD (each costs a few platform reads). */
const MAX_STORIES = 40;

interface Rollup { status: string; stories: number; done: number; closed: number; inProgress: number; notStarted: number; progress: number }

export default async function PrdPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const client = await api();
  const [wi, session] = await Promise.all([settle(client.workItems.get.query({ id })), getSession()]);
  if (!wi.ok) {
    if (wi.error.code === 'NOT_FOUND') notFound();
    return <><PageHeader title="PRD" subtitle={<Mono>{id}</Mono>} /><ErrorPanel error={wi.error} context="workItems.get" /></>;
  }
  const w = wi.data;
  if (w.level === 'story') redirect(`/work/${encodeURIComponent(id)}`);
  const [tree, projectItems, project, decompositions] = await Promise.all([
    settle(client.backlog.tree.query({ rootId: id })),
    settle(client.workItems.list.query({ projectId: w.projectId, limit: 200 })),
    settle(client.projects.get.query({ id: w.projectId })),
    settle(client.backlog.decompositions.query({ id })),
  ]);
  const root = tree.ok ? tree.data.roots[0] : undefined;
  const children = root?.children ?? [];
  const stories = storiesOf(children).sort((a, b) => comparePriority(a.item, b.item));
  const shown = stories.slice(0, MAX_STORIES);
  // each story's current spec (ACs, rules, open questions) + open clarification questions, via the existing queries
  const details = await Promise.all(shown.map(async (s) => {
    const d = await settle(client.workItems.get.query({ id: s.item.workItemId }));
    const spec = d.ok && d.data.spec ? await settle(client.specs.version.query({ specId: d.data.spec.specId, version: d.data.spec.currentVersion })) : null;
    const qs = await settle(client.workItems.questions.query({ id: s.item.workItemId }));
    return { id: s.item.workItemId, spec, questions: qs.ok ? qs.data.items.filter((q) => q.status === 'open') : [] };
  }));
  const byId = new Map(details.map((d) => [d.id, d]));
  const all = flattenTree(children);
  const titles = new Map([...(projectItems.ok ? projectItems.data.items.map((x) => [x.workItemId, x.title] as const) : []), ...all.map((x) => [x.node.item.workItemId, x.node.item.title] as const)]);
  const rollup = (w.backlog?.rollup ?? root?.rollup ?? null) as Rollup | null;
  const writer = canWrite(session, w.projectId);
  const level = w.level as Level;
  const projectName = project.ok ? project.data.name : w.projectId;
  const deps = w.backlog?.dependsOn ?? [];
  const storyDeps = all.filter((x) => x.node.dependsOn.length);

  return (
    <>
      <BackLink href={`/backlog?projectId=${encodeURIComponent(w.projectId)}`} label="Backlog" trail={[
        ...(w.backlog?.parent ? [{ href: `/backlog/${encodeURIComponent(w.backlog.parent.workItemId)}`, label: w.backlog.parent.title }] : []),
        { label: w.title },
      ]} />
      <PageHeader
        title={<><span className="mr-3 align-middle text-xs font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400">{LEVEL_LABEL[level]}</span>{w.title}</>}
        subtitle={<>Product requirements for this {level} in {projectName}. {w.priority ? <>Priority <strong>{PRIORITY_LABEL[w.priority as Priority]}</strong>. </> : null}{w.valueScore !== null ? <>Business value {w.valueScore}. </> : null}<Link href={`/traceability/${encodeURIComponent(id)}`}>Traceability</Link></>}
        actions={writer ? <>
          {level === 'epic' ? <Link className="btn-secondary" href={`/work/new?projectId=${encodeURIComponent(w.projectId)}&level=feature&parent=${encodeURIComponent(id)}`}>Add feature</Link> : null}
          <Link className="btn" href={`/work/new?projectId=${encodeURIComponent(w.projectId)}&level=story&parent=${encodeURIComponent(id)}`}>Add story</Link>
        </> : null} />

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_18rem] lg:gap-10">
        <div className="min-w-0 space-y-10">
          <section aria-labelledby="h-goal">
            <h2 id="h-goal" className="mb-2">Goal</h2>
            {w.description.trim() ? <div className="prose-chat max-w-[72ch]"><Markdown text={w.description} /></div> : <p className="muted text-sm">No goal written yet.</p>}
          </section>

          <section aria-labelledby="h-scope">
            <h2 id="h-scope" className="mb-3">Scope</h2>
            {!tree.ok ? <ErrorPanel error={tree.error} context="backlog.tree" /> : all.length === 0 ? <p className="muted text-sm">Nothing planned under this {level} yet.</p> : (
              <table className="w-full border-collapse text-sm">
                <thead><tr className="border-b border-line text-left text-xs text-zinc-500 dark:border-line-dark dark:text-zinc-400">
                  <th scope="col" className="py-2 pr-3 font-medium">Item</th><th scope="col" className="w-20 py-2 pr-3 font-medium">Priority</th><th scope="col" className="w-44 py-2 font-medium">Status</th>
                </tr></thead>
                <tbody>
                  {all.map(({ node, depth }) => {
                    const c = node.item; const r = node.rollup as Rollup | null;
                    const href = node.level === 'story' ? `/work/${encodeURIComponent(c.workItemId)}` : `/backlog/${encodeURIComponent(c.workItemId)}`;
                    return (
                      <tr key={c.workItemId} className="border-b border-zinc-100 last:border-0 dark:border-zinc-800">
                        <td className="py-2 pr-3"><span style={{ paddingLeft: `${depth * 1.25}rem` }} className="inline-block"><span className="muted mr-2 text-[11px] uppercase">{LEVEL_LABEL[node.level as Level] ?? node.level}</span><Link href={href}>{c.title}</Link></span></td>
                        <td className="py-2 pr-3">{c.priority ? PRIORITY_LABEL[c.priority as Priority] : <span className="text-zinc-400">-</span>}</td>
                        <td className="py-2">{r ? <Badge value={r.status === 'done' ? 'done' : r.status === 'in_progress' ? 'in_progress' : 'pending'} label={`${ROLLUP_LABEL[r.status] ?? r.status} (${r.done}/${r.stories - r.closed})`} /> : <Badge value={c.status} label={STAGE_LABEL[c.status as WorkStatus] ?? c.status} />}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </section>

          <section aria-labelledby="h-decompose">
            <h2 id="h-decompose" className="mb-2">Proposed {level === 'epic' ? 'features' : 'stories'}</h2>
            {decompositions.ok ? <DecompositionPanel workItemId={w.workItemId} level={level} canWrite={writer} proposals={decompositions.data.items as DecompositionView[]} />
              : decompositions.error.code === 'NOT_FOUND' ? <p className="muted text-sm">Backlog decomposition is not enabled on this platform.</p>
              : <ErrorPanel error={decompositions.error} context="backlog.decompositions" />}
          </section>

          <section aria-labelledby="h-deps">
            <h2 id="h-deps" className="mb-3">Dependencies</h2>
            {deps.length === 0 && storyDeps.length === 0 ? <p className="muted text-sm">No requirement dependencies recorded.</p> : (
              <ul className="space-y-1 text-sm">
                {deps.map((d) => <li key={d}>This {level} depends on <Link href={`/work/${encodeURIComponent(d)}`}>{titles.get(d) ?? d}</Link></li>)}
                {storyDeps.map(({ node }) => <li key={node.item.workItemId}><strong className="font-medium">{node.item.title}</strong> depends on {node.dependsOn.map((d, i) => <span key={d}>{i ? ', ' : ''}<Link href={`/work/${encodeURIComponent(d)}`}>{titles.get(d) ?? d}</Link></span>)}</li>)}
              </ul>
            )}
          </section>

          <section aria-labelledby="h-stories">
            <h2 id="h-stories" className="mb-1">Stories and their specifications</h2>
            <p className="muted mb-4 text-sm">Current specification of each story (acceptance criteria, rules, open questions), highest priority first.{stories.length > MAX_STORIES ? ` Showing the first ${MAX_STORIES} of ${stories.length}.` : ''}</p>
            {shown.length === 0 ? <p className="muted text-sm">No stories yet.</p> : (
              <div className="space-y-6">
                {shown.map((s) => {
                  const d = byId.get(s.item.workItemId);
                  const spec = d?.spec;
                  const body = spec?.ok ? spec.data.body : null;
                  return (
                    <article key={s.item.workItemId} className="panel px-5 py-4" aria-labelledby={`st-${s.item.workItemId}`}>
                      <header className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                        <h3 id={`st-${s.item.workItemId}`}><Link href={`/work/${encodeURIComponent(s.item.workItemId)}`}>{s.item.title}</Link></h3>
                        <span className="flex items-center gap-2 text-xs">
                          {s.item.priority ? <span>{PRIORITY_LABEL[s.item.priority as Priority]}</span> : null}
                          <Badge value={s.item.status} label={STAGE_LABEL[s.item.status as WorkStatus] ?? s.item.status} />
                          {spec?.ok ? <span className="muted">spec v{spec.data.version}, {spec.data.status.replace('_', ' ')}</span> : null}
                        </span>
                      </header>
                      {!spec ? <p className="muted text-sm">No specification yet{s.item.status === 'intake' ? ' (the agents draft it after intake and clarification)' : ''}.</p>
                        : !spec.ok ? <ErrorPanel error={spec.error} context="specs.version" /> : body ? (
                          <div className="space-y-3 text-sm">
                            <p className="text-[15px]">{body.goal}</p>
                            <div>
                              <h4 className="mb-1 text-xs font-semibold tracking-wide text-zinc-500 uppercase">Acceptance criteria</h4>
                              <ol className="space-y-1">{body.acceptanceCriteria.map((ac) => (
                                <li key={ac.acId}><Mono>{ac.acId}</Mono> {ac.statement}{ac.given || ac.when || ac.then ? <span className="muted block pl-6 text-xs">{[ac.given && `Given ${ac.given}`, ac.when && `when ${ac.when}`, ac.then && `then ${ac.then}`].filter(Boolean).join(', ')}</span> : null}</li>
                              ))}</ol>
                            </div>
                            {body.rules.length ? <div><h4 className="mb-1 text-xs font-semibold tracking-wide text-zinc-500 uppercase">Business rules</h4><ul className="list-disc pl-5">{body.rules.map((r, i) => <li key={i}>{r}</li>)}</ul></div> : null}
                            {body.nonGoals.length ? <div><h4 className="mb-1 text-xs font-semibold tracking-wide text-zinc-500 uppercase">Non-goals</h4><ul className="list-disc pl-5">{body.nonGoals.map((r, i) => <li key={i}>{r}</li>)}</ul></div> : null}
                            {body.openQuestions.length ? <div><h4 className="mb-1 text-xs font-semibold tracking-wide text-zinc-500 uppercase">Open questions (spec)</h4><ul className="list-disc pl-5">{body.openQuestions.map((q) => <li key={q.id}>{q.question}{q.blocking ? <span className="ml-1 text-xs text-amber-700 dark:text-amber-400">blocking</span> : null}</li>)}</ul></div> : null}
                          </div>
                        ) : null}
                      {d?.questions.length ? (
                        <div className="mt-3 text-sm">
                          <h4 className="mb-1 text-xs font-semibold tracking-wide text-amber-700 uppercase dark:text-amber-400">Waiting for answers</h4>
                          <ul className="list-disc pl-5">{d.questions.map((q) => <li key={q.questionId}>{q.text} <Link href={`/work/${encodeURIComponent(s.item.workItemId)}#questions`} className="text-xs">answer</Link></li>)}</ul>
                        </div>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        <aside className="space-y-8">
          <section aria-labelledby="h-status" className="panel px-4 py-3">
            <h2 id="h-status" className="mb-2 text-[15px]">Status</h2>
            {rollup ? (
              <>
                <p><Badge value={rollup.status === 'done' ? 'done' : rollup.status === 'in_progress' ? 'in_progress' : 'pending'} label={ROLLUP_LABEL[rollup.status] ?? rollup.status} /></p>
                {rollup.stories ? (
                  <>
                    <div className="mt-3 h-2 overflow-hidden rounded bg-zinc-100 dark:bg-hover-dark" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(rollup.progress * 100)} aria-label="Stories done">
                      <div className="h-full bg-emerald-600 dark:bg-emerald-400" style={{ width: `${Math.round(rollup.progress * 100)}%` }} />
                    </div>
                    <p className="muted mt-2 text-xs">{rollup.done} done, {rollup.inProgress} in progress, {rollup.notStarted} not started{rollup.closed ? `, ${rollup.closed} closed` : ''} ({rollup.stories} stories)</p>
                  </>
                ) : null}
              </>
            ) : <p className="muted text-sm">-</p>}
          </section>

          {writer ? (
            <section aria-labelledby="h-edit">
              <h2 id="h-edit" className="mb-2 text-[15px]">Backlog details</h2>
              <BacklogItemEditor workItemId={w.workItemId} level={level} priority={w.priority} valueScore={w.valueScore} parentWorkItemId={w.parentWorkItemId} dependsOn={deps}
                candidates={projectItems.ok ? projectItems.data.items.map((x) => ({ workItemId: x.workItemId, title: x.title, level: x.level })) : []} />
            </section>
          ) : null}

          <section aria-labelledby="h-sources">
            <h2 id="h-sources" className="mb-2 text-[15px]">Requirement sources</h2>
            <AttachmentsPanel workItemId={w.workItemId} attachments={w.backlog?.attachments ?? []} canWrite={writer}
              hint={`Documents describing this ${level}. Attach sources to a story to give its text to the agents.`} />
          </section>
        </aside>
      </div>
    </>
  );
}
