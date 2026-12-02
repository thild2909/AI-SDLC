import Link from 'next/link';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { DesignCodeSection, ImpactSection } from '@/components/traceability/impact-sections';
import { BackLink, Badge, Empty, ErrorPanel, Mono, Notice, PageHeader, Section, TableWrap, Time } from '@/components/ui';
import { LEVEL_LABEL, type Level } from '@/lib/backlog';
import { settle } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { api } from '@/lib/server/trpc';
import {
  GAP_LABEL, GAP_TONE, REQ_KIND_LABEL, REQ_LABEL, pct, shortSha, treeOrder,
  type TraceChain, type TraceChange, type TraceGap, type TraceItem, type TraceRelease,
} from '@/lib/traceability';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Traceability' };

const wiHref = (id: string) => `/work/${encodeURIComponent(id)}`;

function GapBadges({ gaps }: { gaps: TraceGap[] }) {
  if (!gaps.length) return <Badge value="ok" tone="ok" label="no gaps" />;
  const by = new Map<string, TraceGap[]>();
  for (const g of gaps) by.set(g.code, [...(by.get(g.code) ?? []), g]);
  return (
    <span className="inline-flex flex-wrap gap-1">
      {[...by].map(([code, gs]) => (
        <span key={code} title={gs.map((g) => g.message).join('\n')}>
          <Badge value={code} tone={GAP_TONE[gs[0]!.severity] ?? 'warn'} label={`${GAP_LABEL[code] ?? humanize(code)}${gs.length > 1 ? ` ×${gs.length}` : ''}`} />
        </span>
      ))}
    </span>
  );
}

function Change({ c }: { c: TraceChange }) {
  const label = c.prNumber ? `PR #${c.prNumber}` : shortSha(c.sha);
  return c.prUrl ? <a href={c.prUrl} target="_blank" rel="noreferrer"><Mono>{label}</Mono></a> : <Mono title={`${c.repo ?? ''}@${c.sha ?? ''}`}>{label}</Mono>;
}

function Stage({ label, children }: { label: string; children: ReactNode }) {
  return (
    <tr>
      <th scope="row" className="w-32 align-top whitespace-nowrap">{label}</th>
      <td className="align-top">{children}</td>
    </tr>
  );
}

function Releases({ releases }: { releases: TraceRelease[] }) {
  if (!releases.length) return <span className="muted">not released</span>;
  return (
    <ul className="space-y-2">
      {releases.map((r) => (
        <li key={r.releaseId}>
          <Link href={`/deployments/releases/${encodeURIComponent(r.releaseId)}`}>{r.title || r.version}</Link> <Mono>{r.version}</Mono>{' '}
          <Badge value={r.status ?? r.state} />{r.environment ? <span className="muted"> on {r.environment}</span> : null}
          {r.monitoringSignals !== undefined ? <span className="muted text-xs"> · {r.monitoringSignals} monitoring signal(s)</span> : null}
          {r.incidents.length ? (
            <ul className="mt-1 space-y-1 border-l border-line pl-3 dark:border-line-dark">
              {r.incidents.map((i) => (
                <li key={i.incidentId}>
                  Incident <Link href={`/monitoring/${encodeURIComponent(i.incidentId)}`}>{i.title || i.incidentId}</Link>{' '}
                  {i.severity ? <Badge value={i.severity} tone={i.severity === 'sev1' || i.severity === 'sev2' ? 'bad' : 'warn'} label={i.severity} /> : null} <Badge value={i.status ?? i.state} />
                  {i.feedback.length ? <> → feedback {i.feedback.map((f, n) => <span key={f.workItemId}>{n ? ', ' : ''}<Link href={wiHref(f.workItemId)}>{f.title || f.workItemId}</Link> <Badge value={f.status ?? f.state} /></span>)}</>
                    : <span className="muted"> → no follow-up item</span>}
                </li>
              ))}
            </ul>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function ItemChain({ item, depth }: { item: TraceItem; depth: number }) {
  const story = item.level === 'story';
  return (
    <section aria-labelledby={`it-${item.workItemId}`} className="card" style={{ marginLeft: `${Math.min(depth, 3) * 1.25}rem` }}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 id={`it-${item.workItemId}`} className="text-base">
          <span className="muted mr-2 text-[11px] font-semibold tracking-wide uppercase">{LEVEL_LABEL[item.level as Level] ?? item.level}</span>
          <Link href={wiHref(item.workItemId)}>{item.title || item.workItemId}</Link>{' '}
          <Badge value={item.status || item.state} />{item.riskTier ? <span className="muted ml-1 text-xs">{item.riskTier}</span> : null}
        </h2>
        <GapBadges gaps={item.gaps} />
      </div>
      {item.dependsOn.length ? <p className="muted mb-2 text-xs">Depends on {item.dependsOn.map((d, n) => <span key={d}>{n ? ', ' : ''}<Link href={wiHref(d)}><Mono>{d}</Mono></Link></span>)}</p> : null}
      {story || item.requirements.length || item.releases.length ? (
        <TableWrap label={`Traceability chain of ${item.title}`}>
          <table className="tbl">
            <tbody>
              <Stage label="Requirements">
                {item.requirements.length ? (
                  <ul className="space-y-1">
                    {item.requirements.map((r) => (
                      <li key={r.nodeId}>
                        <Badge value={r.type} tone={r.type === 'acceptance' ? 'muted' : 'info'} label={REQ_LABEL[r.type] ?? r.type} /> <Mono>{r.reqId}</Mono> {r.text}{' '}
                        {r.tested ? <Badge value="tested" tone="ok" label={r.state === 'satisfied' ? 'verified' : 'tested'} /> : <Badge value="gap" tone="warn" label="no test" />}
                        {r.acceptance.length ? <span className="muted text-xs"> · via {r.acceptance.join(', ')}</span> : null}
                        {r.tests.length ? <span className="muted text-xs"> · {r.tests.map((t) => `${t.method ?? t.kind} ${t.state ?? ''}`.trim()).join(', ')}</span> : null}
                      </li>
                    ))}
                  </ul>
                ) : <span className="muted">none</span>}
              </Stage>
              {story ? (
                <Stage label="Design">
                  {item.designs.length ? (
                    <ul className="space-y-1">
                      {item.designs.map((d) => (
                        <li key={d.ref}><Mono>{d.schema ?? 'design'}</Mono> <span className="muted">by {d.role ?? 'agent'}</span>{d.summary ? <> — {d.summary}</> : null}{' '}
                          {d.taskId ? <Link href={`/tasks/${encodeURIComponent(d.taskId)}`} className="text-xs">task</Link> : null}</li>
                      ))}
                    </ul>
                  ) : <span className="muted">no design artifact</span>}
                </Stage>
              ) : null}
              {story ? (
                <Stage label="Tasks · runs · code · tests">
                  {item.tasks.length ? (
                    <ul className="space-y-1.5">
                      {item.tasks.map((t) => (
                        <li key={t.taskId}>
                          <Link href={`/tasks/${encodeURIComponent(t.taskId)}`}>{t.title || t.taskId}</Link> <span className="muted text-xs">{t.role}</span> <Badge value={t.status ?? t.state} />
                          <span className="muted text-xs"> · {t.agentRuns.length} run(s){t.agentRuns.length ? ` (${t.agentRuns.map((a) => a.state ?? 'running').join(', ')})` : ''}</span>
                          {t.codeChanges.length ? <> · {t.codeChanges.map((c, n) => <span key={`${c.repo}${c.sha}`}>{n ? ', ' : ''}<Change c={c} /></span>)}</> : null}
                          {t.testRuns.length ? <> · {t.testRuns.map((x) => <span key={x.ref} className="mr-1"><Badge value={x.state} label={`${x.method ?? 'test'} ${x.state ?? ''}`} /></span>)}</> : null}
                          {t.failures ? <span className="text-xs text-red-700 dark:text-red-400"> · {t.failures} failure(s)</span> : null}
                        </li>
                      ))}
                    </ul>
                  ) : <span className="muted">no tasks recorded</span>}
                  {item.codeChanges.length ? <p className="mt-2 text-sm">Merged: {item.codeChanges.map((c, n) => <span key={`${c.repo}${c.sha}`}>{n ? ', ' : ''}<Change c={c} /></span>)}</p> : null}
                </Stage>
              ) : null}
              <Stage label="Release · monitoring · feedback"><Releases releases={item.releases} /></Stage>
            </tbody>
          </table>
        </TableWrap>
      ) : <p className="muted text-sm">Planning container: see its children below.</p>}
    </section>
  );
}

export default async function TraceabilityPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const client = await api();
  const res = await settle(client.traceability.get.query({ id }));
  if (!res.ok) {
    if (res.error.code === 'NOT_FOUND') notFound();
    return <><BackLink href="/work" label="Work items" /><PageHeader title="Traceability" subtitle={<Mono>{id}</Mono>} /><ErrorPanel error={res.error} context="traceability.get" /></>;
  }
  const c = res.data as unknown as TraceChain;
  const isProject = c.root.kind === 'project';
  const s = c.summary ?? {};
  const sev = s.gapsBySeverity ?? {};
  const tree = treeOrder(c.items ?? []);
  const back = isProject ? { href: `/backlog?projectId=${encodeURIComponent(c.root.ref)}`, label: 'Backlog' } : { href: wiHref(c.root.ref), label: c.root.title || 'Work item' };
  const stats: Array<[string, ReactNode]> = [
    ['Requirements tested', <>{s.requirementsTested ?? 0} / {s.requirements ?? 0} <span className="muted">({pct(s.requirementCoverage)})</span></>],
    ['Designs', s.designs ?? 0], ['Tasks', s.tasks ?? 0], ['Agent runs', s.agentRuns ?? 0], ['Commits / PRs', s.codeChanges ?? 0],
    ['Test runs', <>{s.testRuns ?? 0}{s.testsFailed ? <span className="text-red-700 dark:text-red-400"> ({s.testsFailed} failed)</span> : null}</>],
    ['Releases', s.releases ?? 0], ['Incidents', s.incidents ?? 0], ['Feedback items', s.feedbackItems ?? 0],
  ];

  return (
    <>
      <BackLink href={back.href} label={back.label} />
      <PageHeader
        title={<><span className="mr-3 align-middle text-xs font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400">{isProject ? 'Project' : LEVEL_LABEL[c.root.level as Level] ?? 'Work item'}</span>{c.root.title || c.root.ref}</>}
        subtitle={<>Requirements → stories → design → tasks → agent runs → commits → tests → releases → incidents → feedback.{' '}
          {c.projection?.updatedAt ? <span className="muted">Graph updated <Time iso={c.projection.updatedAt} />.</span> : null}</>}
      />
      {c.degraded === 'knowledge_unavailable' ? <Notice tone="bad" className="mb-4">The knowledge graph is unavailable, so the chain cannot be shown right now. {c.gaps[0]?.message}</Notice> : null}
      {c.degraded === 'not_projected' ? <Notice tone="info" className="mb-4">Nothing has been projected into the knowledge graph for this item yet. The projector picks up new platform events within seconds.</Notice> : null}
      {c.projection?.lastError ? <Notice tone="warn" className="mb-4">The last projection run reported: <Mono>{c.projection.lastError}</Mono></Notice> : null}

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_17rem] lg:gap-10">
        <div className="min-w-0 space-y-6">
          {tree.length ? tree.map(({ item, depth }) => <ItemChain key={item.workItemId} item={item} depth={depth} />) : (
            c.degraded ? null : <Empty>No work items in this chain yet.</Empty>
          )}
          {!isProject ? <><DesignCodeSection workItemId={c.root.ref} /><ImpactSection workItemId={c.root.ref} /></> : null}
        </div>
        <aside className="space-y-6">
          <Section title="Coverage" id="coverage">
            <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1.5 text-sm">
              {stats.map(([k, v]) => <div key={k} className="contents"><dt className="muted">{k}</dt><dd className="text-right tabular-nums">{v}</dd></div>)}
            </dl>
          </Section>
          <Section title={`Gaps (${s.gaps ?? c.gaps.length})`} id="gaps">
            {c.gaps.length ? (
              <>
                <p className="mb-3 flex flex-wrap gap-1">
                  {(['error', 'warning', 'info'] as const).map((k) => (sev[k] ? <Badge key={k} value={k} tone={GAP_TONE[k]} label={`${sev[k]} ${k}`} /> : null))}
                </p>
                <ul className="space-y-2 text-sm">
                  {c.gaps.slice(0, 50).map((g, n) => (
                    <li key={`${g.code}-${g.ref}-${n}`}>
                      <Badge value={g.severity} tone={GAP_TONE[g.severity] ?? 'warn'} label={GAP_LABEL[g.code] ?? humanize(g.code)} />
                      <div className="muted mt-0.5 text-xs">{g.message}{g.workItemId && g.workItemId !== c.root.ref ? <> · <a href={`#it-${g.workItemId}`}>{g.workItemId}</a></> : null}</div>
                    </li>
                  ))}
                </ul>
              </>
            ) : <p className="muted text-sm">No gaps: every link of the chain is present.</p>}
          </Section>
          {!isProject ? (
            <Section title="Typed requirements" id="typed-requirements">
              {c.requirements?.length ? (
                <ul className="space-y-1.5 text-sm">
                  {c.requirements.map((r) => (
                    <li key={`${r.specId}-${r.specVersion}-${r.requirementId}`}>
                      <Badge value={r.kind} tone="info" label={REQ_KIND_LABEL[r.kind] ?? r.kind} /> <Mono>{r.requirementId}</Mono> <Badge value={r.status} />
                      <div className="mt-0.5">{r.text}</div>
                      {r.acceptanceRefs.length ? <div className="muted text-xs">AC {r.acceptanceRefs.join(', ')}</div> : null}
                    </li>
                  ))}
                </ul>
              ) : <p className="muted text-sm">No typed requirements recorded from the spec approval.</p>}
            </Section>
          ) : null}
        </aside>
      </div>
    </>
  );
}
