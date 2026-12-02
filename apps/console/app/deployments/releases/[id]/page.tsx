import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ReleaseActionsPanel, type RollbackOption } from '@/components/deployments/release-actions';
import { LogViewer, ReleaseAutoRefresh } from '@/components/deployments/live';
import { BackLink, Badge, DataBlock, Empty, ErrorPanel, KeyValues, Level, Mono, PageHeader, Section, TableWrap, Time } from '@/components/ui';
import { approvalProgress, deployTone, duration, groupEvidence, isInFlight, releaseActions, releaseTimeline, submitTargets } from '@/lib/deployments';
import { settle } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { first, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Release' };

export default async function ReleasePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const { id } = await params;
  const sp = await searchParams;
  const client = await api();
  const session = await getSession();
  const res = await settle(client.deployments.releases.get.query({ id }));
  if (!res.ok) {
    if (res.error.code === 'NOT_FOUND') notFound();
    return <><PageHeader title="Release" subtitle={<Mono>{id}</Mono>} /><ErrorPanel error={res.error} context="deployments.releases.get" /></>;
  }
  const r = res.data;
  const envs = await settle(client.deployments.environments.list.query({ projectId: r.projectId }));
  const baselines = await settle(client.versions.baselines.query({ releaseId: r.releaseId }));
  const actions = releaseActions(r, session?.roles ?? []);
  const targets = envs.ok ? submitTargets(envs.data.items, r.releaseId) : [];
  const current = r.deployments.find((d) => d.deploymentId === r.currentDeploymentId) ?? null;
  const pending = r.approvals.find((a) => a.deploymentId === r.currentDeploymentId && a.decision === 'pending') ?? null;
  const rollbackOptions: RollbackOption[] = (r.status === 'deploying' || r.status === 'verifying') && current?.rollbackPlan
    ? [{ environmentId: current.environmentId, environmentName: current.environmentName, deploymentId: current.deploymentId, strategy: current.rollbackPlan.strategy, toVersion: current.rollbackPlan.toVersion ?? null, steps: current.rollbackPlan.steps }]
    : r.runningOn.flatMap((e) => {
      const d = r.deployments.find((x) => x.kind === 'deploy' && x.environmentId === e.environmentId && x.status === 'succeeded');
      return d?.rollbackPlan && d.rollbackPlan.strategy !== 'none' ? [{ environmentId: e.environmentId, environmentName: e.name, deploymentId: d.deploymentId, strategy: d.rollbackPlan.strategy, toVersion: d.rollbackPlan.toVersion ?? null, steps: d.rollbackPlan.steps }] : [];
    });
  const ev = groupEvidence(r.evidence);
  const timeline = releaseTimeline(r);
  const runs = r.deployments;
  const selected = runs.find((d) => d.deploymentId === first(sp.run)) ?? current ?? runs[0] ?? null;
  const signature = `${r.status}|${r.currentDeploymentId ?? ''}|${r.deployments.map((d) => d.status).join(',')}|${r.approvals.map((a) => a.decisions.length).join(',')}`;

  return (
    <>
      <ReleaseAutoRefresh releaseId={r.releaseId} signature={signature} active={isInFlight(r.status)} />
      <BackLink href={`/deployments?projectId=${encodeURIComponent(r.projectId)}`} label="Deployments" />
      <PageHeader title={<><span className="font-mono">{r.version}</span> · {r.title}</>} subtitle={<><Badge value={r.status} tone={deployTone(r.status)} /> <Level value={r.maxTier} title="highest tier of the included work items" /> <Mono>{r.releaseId}</Mono></>} />

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Section title="Summary" id="summary">
            <KeyValues items={[
              ['Status', <>{humanize(r.status)}{r.statusReason ? <span className="muted"> · {r.statusReason}</span> : null}</>],
              ['Target', r.environmentName ?? '-'],
              ['Running on', r.runningOn.length ? r.runningOn.map((e) => `${e.name} (${e.healthStatus})`).join(', ') : 'not deployed'],
              ['Artifacts', r.artifacts.length ? <ul>{r.artifacts.map((a) => <li key={a.name}><span className="font-medium">{a.name}</span> <Mono>{a.digest}</Mono></li>)}</ul> : 'none recorded'],
              ['Created', <><Time iso={r.createdAt} /> by {r.createdBy}</>],
              ['Released', <Time iso={r.releasedAt} />],
            ]} />
            {r.notes ? <div className="mt-3"><DataBlock value={r.notes} label="Release notes" /></div> : null}
          </Section>

          <Section title={`Work items (${r.workItems.length})`} id="items">
            <TableWrap label="Included work items">
              <table className="tbl">
                <thead><tr><th scope="col">Work item</th><th scope="col">Tier</th><th scope="col">Lifecycle</th><th scope="col">In this release</th><th scope="col">G5 release ready</th><th scope="col">G6 production verified</th></tr></thead>
                <tbody>
                  {r.workItems.map((w) => (
                    <tr key={w.workItemId}>
                      <td><Link href={`/work/${encodeURIComponent(w.workItemId)}`} className="font-medium">{w.title}</Link><div className="mono muted">{w.workItemId}</div></td>
                      <td><Level value={w.riskTier} /></td>
                      <td><Badge value={w.workItemStatus} /></td>
                      <td><Badge value={w.state} tone={deployTone(w.state)} /></td>
                      <td>{w.gates.G5 ? <Badge value={w.gates.G5.status} /> : <Badge value="not_run" label="not evaluated" />}</td>
                      <td>{w.gates.G6 ? <span title={w.gates.G6.reasons.join('\n')}><Badge value={w.gates.G6.status} /></span> : <Badge value="not_run" label="not evaluated" />}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
            <p className="muted mt-2 text-xs">T3/T4 items stay in <em>releasing</em> until production checks (smoke, canary, telemetry) pass.</p>
          </Section>

          <Section title="Evidence" id="evidence">
            {r.evidence.length === 0 ? <Empty>No verification evidence yet. It is recorded by the release workflow while the run is verifying.</Empty> : (
              <div className="space-y-4">
                <EvidenceTable title="Production evidence (G6)" items={ev.production} empty="No production evidence: no production run has been verified." />
                <EvidenceTable title="Release readiness and pre-production checks" items={ev.other} empty="None." />
              </div>
            )}
          </Section>

          <Section title="Deployment timeline" id="timeline">
            {timeline.length === 0 ? <Empty>Not submitted yet.</Empty> : (
              <ol className="relative space-y-3 border-l border-line pl-4 dark:border-line-dark">
                {timeline.map((t, i) => (
                  <li key={i}>
                    <p className="text-sm"><Badge value={t.status} tone={deployTone(t.status)} /> <span className="font-medium">{t.label}</span> <span className="muted text-xs"><Time iso={t.at} /></span></p>
                    {t.detail ? <p className="muted ml-1 text-xs break-words">{t.detail}</p> : null}
                    {t.kind !== 'approval' && t.deploymentId ? <Link className="text-xs" href={`?run=${encodeURIComponent(t.deploymentId)}#logs`}>Logs</Link> : null}
                  </li>
                ))}
              </ol>
            )}
          </Section>

          <Section title="Runs" id="runs">
            {runs.length === 0 ? <Empty>No runs.</Empty> : (
              <TableWrap label="Runs">
                <table className="tbl">
                  <thead><tr><th scope="col">Run</th><th scope="col">Environment</th><th scope="col">Status</th><th scope="col">Approvals</th><th scope="col">Verification</th><th scope="col">Duration</th></tr></thead>
                  <tbody>
                    {runs.map((d) => (
                      <tr key={d.deploymentId} aria-current={selected?.deploymentId === d.deploymentId ? 'true' : undefined}>
                        <td><Link href={`/deployments/runs/${encodeURIComponent(d.deploymentId)}`} className="mono">{d.deploymentId}</Link><div className="muted text-xs">{d.kind} · <Time iso={d.createdAt} /></div></td>
                        <td>{d.environmentName}</td>
                        <td><Badge value={d.status} tone={deployTone(d.status)} />{d.error ? <div className="max-w-xs text-xs text-red-700 dark:text-red-300">{d.error}</div> : null}</td>
                        <td className="tabular-nums">{d.kind === 'deploy' ? (d.requiredApprovals === 0 ? 'by rule' : `${d.requiredApprovals} required`) : '-'}</td>
                        <td>{Object.entries(d.verification).map(([k, v]) => <span key={k} className="mr-1"><Badge value={v.passed ? 'passed' : 'failed'} label={k} /></span>)}{Object.keys(d.verification).length === 0 ? <span className="muted">-</span> : null}</td>
                        <td className="tabular-nums">{duration(d.startedAt, d.finishedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableWrap>
            )}
          </Section>

          {selected ? (
            <Section title={`Logs: ${selected.kind} ${selected.version} on ${selected.environmentName}`} id="logs">
              <LogViewer deploymentId={selected.deploymentId} status={selected.status} />
            </Section>
          ) : null}
        </div>

        <div className="space-y-6">
          <Section title="Actions" id="actions">
            <ReleaseActionsPanel releaseId={r.releaseId} version={r.version} actions={actions} targets={targets} rollbackOptions={rollbackOptions}
              pendingApproval={pending ? { inboxItemId: pending.inboxItemId, progress: approvalProgress(pending), environmentName: pending.environmentName } : null} />
            {!envs.ok ? <ErrorPanel error={envs.error} context="deployments.environments.list" /> : null}
          </Section>

          <Section title="Approvals" id="approvals">
            {r.approvals.length === 0 ? <Empty>No approval requested yet (runs that need none are approved by rule).</Empty> : (
              <ul className="space-y-4">
                {r.approvals.map((a) => (
                  <li key={a.approvalId ?? a.deploymentId} className="text-sm">
                    <p><Badge value={a.decision ?? 'pending'} tone={a.decision === 'pending' ? 'warn' : undefined} /> <span className="font-medium">{a.environmentName}</span> · {approvalProgress(a)}</p>
                    <p className="muted text-xs">requested by {a.requestedBy ?? '-'} · <Time iso={a.requestedAt} />{a.decision === 'pending' ? <> · expires <Time iso={a.expiresAt} /></> : null}{a.inboxItemId ? <> · <Link href="/inbox?kind=approval">Inbox</Link></> : null}</p>
                    {a.decisions.length ? <ul className="mt-1 ml-4 list-disc">{a.decisions.map((d, i) => <li key={i}><span className="font-medium">{d.approver}</span> {d.decision} <Time iso={d.decidedAt} />: “{d.rationale}”</li>)}</ul> : null}
                    {a.cost?.requiresApproval ? (
                      <div className="mt-1 rounded-md border border-amber-300 bg-amber-50 px-2 py-1 text-xs dark:border-amber-700 dark:bg-amber-950" role="note" aria-label="Cost approval">
                        <p className="font-medium">Cost approval required</p>
                        <ul className="ml-4 list-disc">{a.cost.reasons.map((x, i) => <li key={i}>{x}</li>)}</ul>
                        {a.cost.notes.length ? <p className="muted">{a.cost.notes.join(' · ')}</p> : null}
                      </div>
                    ) : a.cost ? <p className="muted text-xs">{a.cost.summary}</p> : null}
                    {a.riskSummary ? <details className="mt-1"><summary className="cursor-pointer text-xs">Risk summary</summary><DataBlock value={a.riskSummary} /></details> : null}
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section title="Rollbacks" id="rollbacks">
            {r.rollbacks.length === 0 ? <Empty>No rollback.</Empty> : (
              <ul className="space-y-3 text-sm">
                {r.rollbacks.map((x) => (
                  <li key={x.rollbackId}>
                    <p><Badge value={x.status} tone={deployTone(x.status)} /> {humanize(x.trigger)} on <span className="font-medium">{x.environmentName}</span> <span className="muted text-xs"><Time iso={x.createdAt} /></span></p>
                    <p className="muted text-xs">{x.reason} · by {x.requestedBy}{x.error ? ` · ${x.error}` : ''}</p>
                    <ol className="ml-5 list-decimal text-xs">{x.plan.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section title="Baseline" id="baseline">
            {!baselines.ok ? <p className="muted text-sm">Baseline unavailable ({baselines.error.message}).</p>
              : baselines.data.items.length === 0 ? <Empty>No baseline yet. It is captured when the release is released.</Empty> : (
                <ul className="space-y-4 text-sm">
                  {baselines.data.items.map((b) => (
                    <li key={b.baselineId}>
                      <p><Badge value={b.intact ? 'passed' : 'failed'} label={b.intact ? 'intact' : 'hash mismatch'} /> revision {b.releaseRevision} <span className="muted text-xs"><Time iso={b.capturedAt} /> by {b.capturedBy}</span></p>
                      <p className="muted text-xs">snapshot <Mono>{b.snapshotHash.slice(0, 16)}…</Mono></p>
                      <ul className="mt-1 ml-4 list-disc text-xs">
                        {b.snapshot.workItems.map((w) => (
                          <li key={w.workItemId}>
                            <span className="mono">{w.workItemId}</span>: spec {w.spec ? <>{w.spec.specId} v{w.spec.version} ({w.spec.status})</> : <span className="muted">none</span>}
                            {w.designs.length ? <> · {w.designs.map((d) => `${d.schema} v${d.version}`).join(', ')}</> : null}
                          </li>
                        ))}
                        {b.snapshot.architecture.map((a) => <li key={a.documentId}>architecture {a.title} v{a.version}</li>)}
                      </ul>
                      {b.snapshot.gaps.length ? <details className="mt-1"><summary className="cursor-pointer text-xs">Gaps ({b.snapshot.gaps.length})</summary><ul className="ml-4 list-disc text-xs">{b.snapshot.gaps.map((g, i) => <li key={i}>{g}</li>)}</ul></details> : null}
                    </li>
                  ))}
                </ul>
              )}
          </Section>
        </div>
      </div>
    </>
  );
}

function EvidenceTable({ title, items, empty }: { title: string; items: Array<{ evidenceId: string; method: string; result: string; authority: string; coverage: { examined?: number; total?: number } | null; summary: string; createdAt: string; deploymentId: string | null; evidenceVersion: number }>; empty: string }) {
  return (
    <div>
      <h3 className="mb-1 text-sm font-semibold">{title}</h3>
      {items.length === 0 ? <p className="muted text-sm">{empty}</p> : (
        <TableWrap label={title}>
          <table className="tbl">
            <thead><tr><th scope="col">Method</th><th scope="col">Result</th><th scope="col">Coverage</th><th scope="col">Run</th><th scope="col">Recorded</th><th scope="col">Evidence</th></tr></thead>
            <tbody>
              {items.map((e) => (
                <tr key={e.evidenceId}>
                  <td>{humanize(e.method)}<div className="muted text-xs">{e.authority}</div></td>
                  <td><Badge value={e.result} /></td>
                  <td className="tabular-nums">{e.coverage ? `${e.coverage.examined ?? '?'}/${e.coverage.total ?? '?'}` : '-'}</td>
                  <td>{e.deploymentId ? <Link href={`/deployments/runs/${encodeURIComponent(e.deploymentId)}`} className="mono">{e.deploymentId.slice(0, 14)}…</Link> : '-'}</td>
                  <td><Time iso={e.createdAt} /></td>
                  <td><Link href={`/evidence/record/${encodeURIComponent(e.evidenceId)}`} className="mono" title={e.summary}>{e.evidenceId.slice(0, 14)}… v{e.evidenceVersion}</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      )}
    </div>
  );
}
