import Link from 'next/link';
import { notFound } from 'next/navigation';
import { IncidentActionsPanel } from '@/components/monitoring/incident-actions';
import { BackLink, Badge, Empty, ErrorPanel, KeyValues, Level, Mono, Notice, PageHeader, Section, TableWrap, Time } from '@/components/ui';
import { settle } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { actionTone, healthTone, incidentActions, incidentTone, severityTone, since, type RcaEvidence } from '@/lib/monitoring';
import { monitoringApi } from '@/lib/server/monitoring';
import { getSession } from '@/lib/server/session';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Incident' };

const evidenceLink = (e: RcaEvidence) => {
  if (!e.ref) return null;
  if (e.kind === 'deployment') return `/deployments/runs/${encodeURIComponent(e.ref)}`;
  if (e.kind === 'release') return `/deployments/releases/${encodeURIComponent(e.ref)}`;
  if (e.kind === 'work_item') return `/work/${encodeURIComponent(e.ref)}`;
  if (e.kind === 'change') return `/reviews/${encodeURIComponent(e.ref)}`;
  return null;
};

export default async function IncidentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [res, session] = await Promise.all([settle(monitoringApi.incident(id)), getSession()]);
  if (!res.ok) {
    if (res.error.code === 'NOT_FOUND') notFound();
    return <><BackLink href="/monitoring" label="Monitoring" /><PageHeader title="Incident" subtitle={<Mono>{id}</Mono>} /><ErrorPanel error={res.error} context="monitoring.incident" /></>;
  }
  const i = res.data;
  const actions = incidentActions(i, session);
  const rel = i.suspectedRelease;
  return (
    <>
      <BackLink href="/monitoring" label="Monitoring" />
      <PageHeader title={i.title} subtitle={<>
        <Badge value={i.severity} tone={severityTone(i.severity)} label={i.severity} /> <Badge value={i.status} tone={incidentTone(i.status)} /> <span className="muted">{humanize(i.classification)} · {humanize(i.source)}</span> <Mono>{i.incidentId}</Mono>
      </>} />
      {i.rollbackSuggested ? (
        <Notice tone="bad" className="mb-4">Rollback suggested: this sev1 incident is correlated with release <strong>{rel?.version ?? i.rca?.suspectedReleaseId}</strong>, which is still running on {i.environment?.name ?? 'the environment'}. Rolling back is a human decision.</Notice>
      ) : null}
      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <Section title="Actions" id="actions">
            <IncidentActionsPanel incidentId={i.incidentId} actions={actions} bugWorkItemId={i.bugWorkItemId}
              rollbackTarget={i.rca?.suspectedReleaseId ? { releaseId: i.rca.suspectedReleaseId, version: rel?.version ?? null, environmentName: i.environment?.name ?? null, suggested: i.rollbackSuggested, isCurrent: i.suspectedReleaseIsCurrent } : null} />
          </Section>

          <Section title="Root cause analysis" id="rca">
            {!i.rca ? <Empty>No RCA yet. It is computed when the incident opens; use “Re-run RCA” to compute it now.</Empty> : (
              <div className="space-y-3 text-sm">
                <p>{i.rca.suspectedCause}</p>
                <p className="flex flex-wrap items-center gap-2">
                  <Badge value={i.rca.recommendedAction} tone={actionTone(i.rca.recommendedAction)} label={`Recommended: ${i.rca.recommendedAction}`} />
                  <span className="muted">confidence {Math.round(i.rca.confidence * 100)}% · {i.rca.method} correlation · computed <Time iso={i.rca.computedAt} /></span>
                </p>
                {i.rca.suspectedWorkItemIds.length ? (
                  <p>Suspected work items: {i.rca.suspectedWorkItemIds.map((w, n) => <span key={w}>{n ? ', ' : ''}<Link href={`/work/${encodeURIComponent(w)}`} className="mono">{w}</Link></span>)}</p>
                ) : null}
                <div>
                  <p className="font-medium">Evidence</p>
                  <ul className="mt-1 space-y-1">
                    {i.rca.evidence.map((e, n) => {
                      const href = evidenceLink(e);
                      return <li key={n} className="flex gap-2"><Badge value={e.kind} tone="info" /><span>{href ? <Link href={href}>{e.summary}</Link> : e.summary}</span></li>;
                    })}
                  </ul>
                </div>
              </div>
            )}
          </Section>

          <Section title="AI hypotheses (Monitoring Agent)" id="ai-rca">
            {!i.aiRca ? <Empty>No AI analysis yet. It runs in the background after the deterministic RCA when the intelligence service is configured.</Empty> : (
              <div className="space-y-3 text-sm">
                <Notice tone="info">Proposal only: these hypotheses never trigger a rollback or any other action. They are generated from signals and changes that are treated as untrusted data.</Notice>
                {i.aiRca.summary ? <p>{i.aiRca.summary}</p> : null}
                <p className="flex flex-wrap items-center gap-2">
                  <Badge value={i.aiRca.recommendedAction} tone={actionTone(i.aiRca.recommendedAction)} label={`Proposed: ${i.aiRca.recommendedAction}`} />
                  <Badge value={i.aiRca.decidedBy} tone={i.aiRca.decidedBy === 'model' ? 'info' : 'muted'} label={i.aiRca.decidedBy === 'model' ? 'model' : 'rule fallback'} />
                  <span className="muted">computed <Time iso={i.aiRca.computedAt} />{i.aiRca.agentRunId ? <> · run <Mono>{i.aiRca.agentRunId}</Mono></> : null}</span>
                </p>
                <ol className="space-y-2">
                  {i.aiRca.hypotheses.map((h) => (
                    <li key={h.id} className="rounded border p-2">
                      <p className="flex flex-wrap items-center gap-2"><Mono>{h.id}</Mono><Badge value={h.category} tone="info" label={humanize(h.category)} /><span className="muted">confidence {Math.round(h.confidence * 100)}%</span></p>
                      <p className="mt-1">{h.statement}</p>
                      {h.suspectedWorkItemId || h.suspectedChangeRef ? (
                        <p className="muted text-xs">
                          {h.suspectedWorkItemId ? <>work item <Link href={`/work/${encodeURIComponent(h.suspectedWorkItemId)}`} className="mono">{h.suspectedWorkItemId}</Link> </> : null}
                          {h.suspectedChangeRef ? <>change <Mono>{h.suspectedChangeRef}</Mono></> : null}
                        </p>
                      ) : null}
                      {h.evidenceRefs.length ? <p className="muted text-xs">evidence: {h.evidenceRefs.join(', ')}</p> : <p className="muted text-xs">no supporting evidence cited</p>}
                    </li>
                  ))}
                </ol>
                {i.aiRca.notes.length ? <ul className="muted list-disc pl-5 text-xs">{i.aiRca.notes.map((n, k) => <li key={k}>{n}</li>)}</ul> : null}
              </div>
            )}
          </Section>

          <Section title="Timeline" id="timeline">
            {i.events.length === 0 ? <Empty>No events.</Empty> : (
              <ol className="space-y-2 text-sm">
                {i.events.map((e) => (
                  <li key={e.eventId} className="flex flex-wrap gap-x-3 gap-y-1">
                    <span className="muted w-40 shrink-0"><Time iso={e.at} /></span>
                    <Badge value={e.kind} tone={e.kind === 'bug_failed' ? 'bad' : e.kind === 'opened' ? 'warn' : 'info'} />
                    <span className="min-w-0 flex-1">{e.summary} <span className="muted text-xs">({e.actor})</span></span>
                  </li>
                ))}
              </ol>
            )}
          </Section>

          <Section title={`Signals (${i.signals.length}${i.signalCount > i.signals.length ? ` of ${i.signalCount}` : ''})`} id="signals">
            {i.signals.length === 0 ? <Empty>No signals linked.</Empty> : (
              <TableWrap label="Signals">
                <table className="tbl">
                  <thead><tr><th scope="col">Observed</th><th scope="col">Signal</th><th scope="col">Value</th><th scope="col">Message</th><th scope="col">State</th></tr></thead>
                  <tbody>
                    {i.signals.map((s) => (
                      <tr key={s.signalId}>
                        <td><Time iso={s.observedAt} /></td>
                        <td><Mono>{s.name}</Mono><div className="muted text-xs">{s.source} · {s.kind}</div></td>
                        <td className="tabular-nums">{s.value ?? '-'}{s.threshold !== null ? <span className="muted text-xs"> / {s.threshold}</span> : null}</td>
                        <td className="max-w-md truncate" title={s.message}>{s.message}</td>
                        <td>{s.resolved ? <Badge value="resolved" tone="ok" /> : s.anomalous ? <Badge value="anomalous" tone="bad" /> : <Badge value="normal" tone="muted" />}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableWrap>
            )}
          </Section>
        </div>

        <div className="space-y-6">
          <Section title="Incident" id="facts">
            <KeyValues items={[
              ['First seen', <Time key="f" iso={i.firstSeenAt} />], ['Last seen', <Time key="l" iso={i.lastSeenAt} />],
              ['Duration', since(i.firstSeenAt, i.resolvedAt)], ['Signals', String(i.signalCount)],
              ['Acknowledged', i.acknowledgedAt ? <span key="a"><Time iso={i.acknowledgedAt} /> by {i.acknowledgedBy}</span> : '-'],
              ['Mitigated', <Time key="m" iso={i.mitigatedAt} />],
              ['Resolved', i.resolvedAt ? <span key="r"><Time iso={i.resolvedAt} /> by {i.resolvedBy}</span> : '-'],
              ['Resolution', i.resolution ?? '-'],
              ['Bug work item', i.bugWorkItemId ? <Link key="b" href={`/work/${encodeURIComponent(i.bugWorkItemId)}`} className="mono">{i.bugWorkItemId}</Link> : 'not filed'],
            ]} />
          </Section>
          <Section title="Environment" id="environment">
            {!i.environment ? <p className="muted text-sm">Not bound to an environment.</p> : (
              <KeyValues items={[
                ['Name', `${i.environment.name} (${humanize(i.environment.kind)})`],
                ['Health', <Badge key="h" value={i.environment.healthStatus} tone={healthTone(i.environment.healthStatus)} />],
                ['Checked', <Time key="c" iso={i.environment.healthCheckedAt} />],
                ['Running', i.environment.currentReleaseId ? <Link key="r" href={`/deployments/releases/${encodeURIComponent(i.environment.currentReleaseId)}`} className="mono">{i.environment.currentReleaseId}</Link> : 'nothing tracked'],
              ]} />
            )}
          </Section>
          {[{ title: 'Suspected release', r: i.suspectedRelease, id: 'suspected' }, { title: 'Release at detection', r: i.release, id: 'release' }].filter((x) => x.r).map(({ title, r, id: sid }) => (
            <Section key={sid} title={title} id={sid}>
              <p className="text-sm"><Link href={`/deployments/releases/${encodeURIComponent(r!.releaseId)}`} className="font-mono font-medium">{r!.version}</Link> {r!.title} <Badge value={r!.status} /></p>
              {r!.items.length ? (
                <ul className="mt-2 space-y-1 text-sm">{r!.items.map((w) => <li key={w.workItemId}><Level value={w.riskTier} /> <Link href={`/work/${encodeURIComponent(w.workItemId)}`}>{w.title}</Link></li>)}</ul>
              ) : <p className="muted text-sm">No work items.</p>}
            </Section>
          ))}
        </div>
      </div>
    </>
  );
}
