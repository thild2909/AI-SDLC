import { Check, CircleDot, Hand, X } from 'lucide-react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { CancelRunButton, RunAutoRefresh } from '@/components/project-run/live';
import { BackLink, Badge, Empty, ErrorPanel, KeyValues, Mono, Notice, Panel, StatTile, TableWrap, Time } from '@/components/ui';
import { canWrite } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { formatRelative, formatUsd, humanize, slaState } from '@/lib/format';
import { first, type SearchParams } from '@/lib/params';
import {
  DECISION_CLASS_TONE, MODE_LABEL, boardColumns, decisionClassLabel, decisionCounts, inboxItemHref, isActiveRun, outcomeLabel, outcomeTone, phaseLabel, readDelivery,
  runHref, runSignature, runStatusLabel, runStatusTone, subtypeLabel, timelineSteps, type AutonomyMode, type DeliveryView, type StepState,
} from '@/lib/project-run';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';
import type { RouterOutputs } from '@/lib/trpc/types';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Project run' };

type RunView = RouterOutputs['projectRuns']['get'];

export default async function ProjectRunPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const { id } = await params;
  const sp = await searchParams;
  const runId = first(sp.runId);
  const client = await api();
  const [p, view, history, session] = await Promise.all([
    settle(client.projects.get.query({ id })),
    settle(client.projectRuns.get.query({ projectId: id, ...(runId ? { runId } : {}) })),
    settle(client.projectRuns.list.query({ projectId: id })),
    getSession(),
  ]);
  if (!p.ok && p.error.code === 'NOT_FOUND') notFound();
  const name = p.ok ? p.data.name : id;
  const pid = encodeURIComponent(id);
  const writer = canWrite(session, id);
  const back = <BackLink href="/projects" label="Projects" trail={[{ href: `/projects/${pid}`, label: name }, { label: 'Project run' }]} />;

  if (!view.ok) {
    if (view.error.code === 'NOT_FOUND' && !runId) {
      return (
        <>
          {back}
          <h1 className="mb-6">Project run</h1>
          <Empty>
            {name} has no project run yet.{' '}
            {writer ? <Link href={`/request?project=${pid}`}>Describe the product you want built</Link> : 'A member of the project can start one.'}
          </Empty>
        </>
      );
    }
    return <>{back}<h1 className="mb-6">Project run</h1><ErrorPanel error={view.error} context="projectRuns.get" /></>;
  }

  const v = view.data;
  const run = v.run;
  const active = isActiveRun(run.status);
  const steps = timelineSteps(v.timeline, run.phase, run.status);
  const delivery = readDelivery(v.delivery);
  const counts = decisionCounts(v.decisions);
  const storyCount = v.stories.filter((s) => s.level === 'story').length;
  const doneCount = (v.board.done ?? []).length;
  const latest = history.ok ? history.data.items[0]?.runId : undefined;

  return (
    <>
      {back}
      <header className="mb-6 flex flex-wrap items-start justify-between gap-x-8 gap-y-4 border-b border-line pb-5 dark:border-line-dark">
        <div className="min-w-0">
          <h1 className="break-words">{run.title}</h1>
          <p className="mt-2 flex flex-wrap items-center gap-2 text-sm">
            <Badge value={run.status} tone={runStatusTone(run.status)} label={runStatusLabel(run.status)} />
            <span className="muted">Now: <span className="text-ink dark:text-zinc-100">{phaseLabel(run.phase)}</span></span>
            <span className="muted">· {MODE_LABEL[run.mode as AutonomyMode] ?? run.mode} mode</span>
            <span className="muted">· started <time dateTime={run.createdAt}>{formatRelative(run.createdAt)}</time></span>
            {run.finishedAt ? <span className="muted">· finished <Time iso={run.finishedAt} /></span> : null}
          </p>
          {runId && latest && runId !== latest ? <p className="muted mt-1 text-xs">This is an earlier run. <Link href={runHref(id)}>Go to the latest run</Link>.</p> : null}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <RunAutoRefresh projectId={id} runId={run.runId} signature={runSignature(v)} active={active} />
          {run.epicWorkItemId ? <Link href={`/backlog/${encodeURIComponent(run.epicWorkItemId)}`} className="btn-secondary">Backlog</Link> : null}
          {active && writer ? <CancelRunButton projectId={id} /> : null}
          {!active && writer ? <Link href={`/request?project=${pid}`} className="btn">Start a new run</Link> : null}
        </div>
      </header>

      {run.statusReason ? <Notice tone={run.status === 'failed' ? 'bad' : run.status === 'done' ? 'ok' : 'warn'} className="mb-6">{run.statusReason}</Notice> : null}

      <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 space-y-8">
          <WaitingForYou items={v.waitingForYou} mode={run.mode} />

          {delivery ? <DeliveryPanel d={delivery} /> : null}

          <Panel id="h-board" title="Stories" description={storyCount ? `${doneCount} of ${storyCount} done` : 'Stories appear once the backlog is accepted.'}>
            {storyCount === 0 ? <p className="muted text-sm">No stories yet.</p> : (
              <div className="-mx-1 flex gap-3 overflow-x-auto px-1 pb-2" role="region" aria-label="Stories board" tabIndex={0}>
                {boardColumns(v.board).filter((c) => c.stories.length || ['backlog', 'in_progress', 'review', 'done'].includes(c.column)).map((c) => (
                  <section key={c.column} aria-label={c.label} className="w-60 shrink-0">
                    <h3 className="muted mb-2 text-xs font-medium">{c.label} <span className="tabular-nums">{c.stories.length}</span></h3>
                    <ul className="space-y-2">
                      {c.stories.map((s) => (
                        <li key={s.workItemId} className="panel p-3 text-sm">
                          <Link href={`/work/${encodeURIComponent(s.workItemId)}`} className="font-medium text-inherit no-underline hover:underline">{s.title}</Link>
                          <p className="muted mt-1 flex flex-wrap gap-x-2 text-xs">
                            {s.priority ? <span>{humanize(s.priority)}</span> : null}
                            <span>{humanize(s.status)}</span>
                            {/^T[2-4]$/.test(s.riskTier) ? <span className="text-amber-700 dark:text-amber-400">{s.riskTier}</span> : null}
                            {s.reworkRound ? <span>rework {s.reworkRound}</span> : null}
                            {s.dependsOn.length ? <span title={s.dependsOn.join(', ')}>{s.dependsOn.length} dependenc{s.dependsOn.length === 1 ? 'y' : 'ies'}</span> : null}
                          </p>
                        </li>
                      ))}
                    </ul>
                  </section>
                ))}
              </div>
            )}
          </Panel>

          <Panel id="h-decisions" flush title="Decision log"
            description={counts.total ? `${counts.total} decision${counts.total === 1 ? '' : 's'}: ${counts.auto} taken by policy, ${counts.asked} asked you` : 'Decisions taken by policy or asked of you are recorded here.'}>
            {v.decisions.length === 0 ? <p className="muted p-5 text-sm">No decisions recorded yet.</p> : (
              <TableWrap label="Decision log">
                <table className="tbl min-w-[900px]">
                  <thead><tr><th scope="col">Action</th><th scope="col">Class</th><th scope="col">Kind</th><th scope="col">Rule</th><th scope="col">Outcome</th><th scope="col">Reversible</th><th scope="col">Reason</th><th scope="col">When</th></tr></thead>
                  <tbody>
                    {v.decisions.map((d) => (
                      <tr key={d.decisionId}>
                        <td className="font-mono text-xs break-all">
                          {d.action}
                          {d.workItemId ? <Link href={`/work/${encodeURIComponent(d.workItemId)}`} className="muted mt-0.5 block font-sans">work item</Link> : null}
                        </td>
                        <td><Badge value={d.decisionClass} tone={DECISION_CLASS_TONE[d.decisionClass] ?? 'muted'} label={decisionClassLabel(d.decisionClass)} /></td>
                        <td className="text-xs">{d.subtype ? subtypeLabel(d.subtype) : <span className="muted">-</span>}</td>
                        <td className="font-mono text-xs">{d.rule}</td>
                        <td><Badge value={d.outcome} tone={outcomeTone(d.outcome)} label={outcomeLabel(d.outcome)} /></td>
                        <td className="text-xs">{d.reversible ? 'Yes' : <span className="font-medium text-amber-700 dark:text-amber-400">No</span>}</td>
                        <td className="max-w-[28ch] text-xs">{d.reason || <span className="muted">-</span>}</td>
                        <td className="text-xs whitespace-nowrap"><Time iso={d.createdAt} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableWrap>
            )}
          </Panel>
        </div>

        <aside className="space-y-8 text-sm">
          <section aria-labelledby="h-phases">
            <h2 id="h-phases" className="mb-3 text-base font-semibold">Progress</h2>
            <ol className="space-y-0">
              {steps.map((s, i) => (
                <li key={s.phase} className="relative flex gap-3 pb-3 last:pb-0">
                  {i < steps.length - 1 ? <span aria-hidden className={`absolute top-5 left-[9px] h-[calc(100%-12px)] w-px ${s.state === 'done' ? 'bg-emerald-400 dark:bg-emerald-700' : 'bg-zinc-200 dark:bg-zinc-700'}`} /> : null}
                  <StepIcon state={s.state} />
                  <div className={`min-w-0 ${s.state === 'pending' ? 'text-zinc-400 dark:text-zinc-500' : ''}`}>
                    <p className={s.state === 'current' || s.state === 'waiting' || s.state === 'failed' ? 'font-medium' : ''}>
                      {s.label}<span className="sr-only"> ({s.state})</span>
                    </p>
                    {s.at ? <p className="muted text-xs"><time dateTime={s.at}>{formatRelative(s.at)}</time></p> : null}
                    {s.note ? <p className="muted text-xs break-words">{s.note}</p> : null}
                  </div>
                </li>
              ))}
            </ol>
            {run.phase && ['failed', 'cancelled', 'stopped'].includes(run.phase) ? <p className="mt-2"><Badge value={run.phase} tone={runStatusTone(run.phase)} label={phaseLabel(run.phase)} /></p> : null}
          </section>

          <section aria-labelledby="h-request">
            <h2 id="h-request" className="mb-2 text-base font-semibold">Your request</h2>
            <details>
              <summary className="cursor-pointer line-clamp-3 whitespace-pre-wrap break-words">{v.request}</summary>
              <p className="mt-2 whitespace-pre-wrap break-words">{v.request}</p>
            </details>
          </section>

          <section aria-labelledby="h-limits">
            <h2 id="h-limits" className="mb-3 text-base font-semibold">Run</h2>
            <KeyValues items={[
              ['Mode', MODE_LABEL[run.mode as AutonomyMode] ?? run.mode],
              ['PRD confirmed', run.prdConfirmedAt ? <><Time iso={run.prdConfirmedAt} />{run.prdConfirmedBy ? <span className="muted"> by {run.prdConfirmedBy}</span> : null}</> : 'Not yet'],
              ['Spending limit', run.budget.maxUsd !== undefined ? formatUsd(run.budget.maxUsd) : 'Default'],
              ['Token limit', run.budget.maxTokens !== undefined ? run.budget.maxTokens.toLocaleString('en-US') : 'Default'],
              ['Deadline', run.budget.deadlineAt ? <Time iso={run.budget.deadlineAt} /> : 'None'],
              ['In parallel', run.budget.wipLimit ?? 'Default'],
              ['Requested by', run.requestedBy],
              ['Run', <Mono key="r">{run.runId}</Mono>],
            ]} />
          </section>

          <section aria-labelledby="h-history">
            <h2 id="h-history" className="mb-3 text-base font-semibold">Run history</h2>
            {!history.ok ? <p className="muted">Could not load runs: {history.error.message}</p> : history.data.items.length === 0 ? <p className="muted">No runs.</p> : (
              <ul className="space-y-2">
                {history.data.items.map((h) => (
                  <li key={h.runId} className="min-w-0">
                    {h.runId === run.runId ? <span className="font-medium">{h.title}</span> : <Link href={runHref(id, h.runId)}>{h.title}</Link>}
                    <p className="muted flex flex-wrap items-center gap-2 text-xs">
                      <Badge value={h.status} tone={runStatusTone(h.status)} label={runStatusLabel(h.status)} />
                      <time dateTime={h.createdAt}>{formatRelative(h.createdAt)}</time>
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </>
  );
}

function StepIcon({ state }: { state: StepState }) {
  const base = 'relative z-[1] mt-0.5 flex size-[19px] shrink-0 items-center justify-center rounded-full';
  if (state === 'done') return <span className={`${base} bg-emerald-600 text-white dark:bg-emerald-500`}><Check className="size-3" aria-hidden /></span>;
  if (state === 'failed') return <span className={`${base} bg-red-600 text-white`}><X className="size-3" aria-hidden /></span>;
  if (state === 'waiting') return <span className={`${base} bg-amber-500 text-white`}><Hand className="size-3" aria-hidden /></span>;
  if (state === 'current') return <span className={`${base} bg-brand-600 text-white`}><CircleDot className="size-3 animate-pulse" aria-hidden /></span>;
  return <span className={`${base} border border-zinc-300 bg-canvas dark:border-zinc-600 dark:bg-page-dark`} />;
}

function WaitingForYou({ items, mode }: { items: RunView['waitingForYou']; mode: string }) {
  return (
    <section aria-labelledby="h-waiting" className={items.length ? 'border-l-[3px] border-amber-500 pl-5 dark:border-amber-400' : ''}>
      <h2 id="h-waiting" className="mb-1 text-lg font-semibold">Waiting for you <span className="muted text-sm font-normal tabular-nums">{items.length}</span></h2>
      {items.length === 0 ? (
        <p className="muted text-sm">Nothing needs you right now.{mode === 'requester' ? ' The AI handles technical decisions and logs them below.' : ''}</p>
      ) : (
        <>
          <p className="muted mb-3 text-sm">Answer or decide these so the work can continue. Each one opens in the Inbox.</p>
          <ul className="space-y-3">
            {items.map((w) => {
              const sla = slaState(w.slaDueAt);
              const opts = (w.options ?? []) as Array<{ id?: string; label?: string; description?: string }>;
              return (
                <li key={w.itemId} className="panel p-4">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <Link href={inboxItemHref(w.itemId)} className="font-medium">{w.title}</Link>
                    <span className="flex items-center gap-2 text-xs">
                      <Badge value={w.kind} tone="warn" />
                      {w.slaDueAt ? <span className={sla.tone === 'bad' ? 'text-red-700 dark:text-red-400' : sla.tone === 'warn' ? 'text-amber-700 dark:text-amber-400' : 'muted'}>{sla.label}</span> : null}
                    </span>
                  </div>
                  {w.question ? <p className="mt-2 text-sm whitespace-pre-wrap break-words">{w.question}</p> : null}
                  {opts.length ? (
                    <ul className="mt-2 flex flex-wrap gap-2 text-xs">
                      {opts.map((o, i) => (
                        <li key={o.id ?? i} className="rounded-md bg-zinc-100 px-2 py-1 dark:bg-hover-dark">
                          {o.label ?? o.id}{o.id && o.id === w.recommendedOptionId ? <span className="ml-1 font-medium text-emerald-700 dark:text-emerald-400">(recommended)</span> : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  <p className="mt-3 text-sm"><Link href={inboxItemHref(w.itemId)} className="btn-secondary">{w.kind === 'question' ? 'Answer' : 'Decide'}</Link>
                    {w.workItemId ? <Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="muted ml-3 text-xs">work item</Link> : null}
                  </p>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}

function DeliveryPanel({ d }: { d: DeliveryView }) {
  return (
    <Panel id="h-delivery" title="Delivery package" description={d.generatedAt ? <>Prepared <Time iso={d.generatedAt} /></> : undefined}>
      <div className="space-y-6 text-sm">
        {d.summary ? <p className="whitespace-pre-wrap break-words text-[15px]">{d.summary}</p> : null}

        <div className="grid gap-3 sm:grid-cols-3">
          <StatTile label="Stories delivered" value={d.acceptance ? `${d.acceptance.storiesDelivered}/${d.acceptance.storiesTotal}` : String(d.stories.filter((s) => s.level === 'story' && ['done', 'releasing'].includes(s.status)).length)}
            hint={d.acceptance ? `Must-haves ${d.acceptance.mustDone}/${d.acceptance.mustTotal}${d.acceptance.passed ? ', accepted' : ''}` : undefined} />
          <StatTile label="Cost" value={d.usage ? formatUsd(d.usage.usd) : '-'} hint={d.usage ? `${d.usage.tokens.toLocaleString('en-US')} tokens` : undefined} />
          <StatTile label="Decisions" value={d.decisions ? d.decisions.total : '-'} hint={d.decisions ? `${d.decisions.autoDecided} by policy, ${d.decisions.askedUser} by you` : undefined} />
        </div>

        {d.acceptance && (d.acceptance.notes.length || d.acceptance.uncovered.length) ? (
          <Notice tone={d.acceptance.passed ? 'info' : 'warn'}>
            {[...d.acceptance.notes, ...d.acceptance.uncovered.map((u) => `Not covered: ${u}`)].join('. ')}
          </Notice>
        ) : null}

        {d.prd ? (
          <div>
            <h3 className="mb-1 font-semibold">What was agreed (PRD)</h3>
            {d.prd.goal ? <p className="mb-2 whitespace-pre-wrap break-words">{d.prd.goal}</p> : null}
            {d.prd.requirements.length ? (
              <details>
                <summary className="cursor-pointer">{d.prd.requirements.length} requirement{d.prd.requirements.length === 1 ? '' : 's'}</summary>
                <ul className="mt-2 list-disc space-y-1 pl-5">{d.prd.requirements.map((r, i) => <li key={i} className="break-words">{r}</li>)}</ul>
              </details>
            ) : null}
            {d.prd.acceptance.length ? (
              <details className="mt-1">
                <summary className="cursor-pointer">{d.prd.acceptance.length} acceptance criteri{d.prd.acceptance.length === 1 ? 'on' : 'a'}</summary>
                <ul className="mt-2 list-disc space-y-1 pl-5">{d.prd.acceptance.map((r, i) => <li key={i} className="break-words">{r}</li>)}</ul>
              </details>
            ) : null}
          </div>
        ) : null}

        {d.stories.length ? (
          <details>
            <summary className="cursor-pointer font-semibold">Features and stories ({d.stories.length})</summary>
            <ul className="mt-2 divide-y divide-zinc-100 dark:divide-zinc-800">
              {d.stories.map((s) => (
                <li key={s.workItemId} className={`flex items-baseline justify-between gap-3 py-1.5 ${s.level !== 'story' ? 'font-medium' : 'pl-4'}`}>
                  <Link href={`/work/${encodeURIComponent(s.workItemId)}`} className="min-w-0 truncate text-inherit">{s.title}</Link>
                  <Badge value={s.status} />
                </li>
              ))}
            </ul>
          </details>
        ) : null}

        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h3 className="mb-1 font-semibold">Release</h3>
            {!d.release ? <p className="muted">No release.</p> : (
              <p className="flex flex-wrap items-center gap-2">
                <Badge value={d.release.status} />
                {d.release.version ? <span className="font-mono text-xs">{d.release.version}</span> : null}
                {d.release.environment ? <span className="muted">to {d.release.environment}</span> : null}
                {d.release.releaseId ? <Link href={`/deployments/releases/${encodeURIComponent(d.release.releaseId)}`}>Open release</Link> : null}
                {d.release.reason ? <span className="muted">{d.release.reason}</span> : null}
              </p>
            )}
          </div>
          {d.links.length ? (
            <nav aria-label="Delivery links" className="flex flex-wrap gap-2">
              {d.links.map((l) => <Link key={l.href} href={l.href} className="btn-secondary">{l.label}</Link>)}
            </nav>
          ) : null}
        </div>
      </div>
    </Panel>
  );
}
