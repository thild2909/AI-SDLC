import { Activity, Bug, Clock, Siren, Undo2 } from 'lucide-react';
import Link from 'next/link';
import { ModuleHeader } from '@/components/module-page';
import { Badge, Empty, ErrorPanel, Section, StatTile, TableWrap, Time } from '@/components/ui';
import { settle } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { healthTone, incidentTone, INCIDENT_STATUSES, severityTone, SEVERITIES, since } from '@/lib/monitoring';
import { first, firstOf, withParams, type SearchParams } from '@/lib/params';
import { monitoringApi } from '@/lib/server/monitoring';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Monitoring' };

export default async function Monitoring({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const client = await api();
  const projects = await settle(client.projects.list.query());
  const projectId = first(sp.projectId) ?? (projects.ok && projects.data.items.length === 1 ? projects.data.items[0]!.projectId : undefined);
  const status = firstOf(sp.status, INCIDENT_STATUSES);
  const severity = firstOf(sp.severity, SEVERITIES);
  const environmentId = first(sp.environmentId);
  // default view: everything that is not resolved yet
  const showAll = first(sp.view) === 'all';
  const cursor = first(sp.cursor);
  const [summary, incidents] = await Promise.all([
    settle(monitoringApi.summary(projectId)),
    settle(monitoringApi.incidents({ projectId, environmentId, status, severity, active: !status && !showAll ? 'true' : undefined, cursor, limit: '25' })),
  ]);
  const projectName = new Map(projects.ok ? projects.data.items.map((p) => [p.projectId, p.name]) : []);

  return (
    <>
      <ModuleHeader layer="Engineering Workspace" title="Monitoring" Icon={Activity}
        subtitle="Health of what is deployed. Alerts, error events and probes become incidents with a proposed root cause; serious ones land in the backlog as bug work items." />

      {summary.ok ? (
        <div className="mb-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          <StatTile label="Active incidents" value={summary.data.active} icon={<Siren className="size-4" aria-hidden />}
            hint={SEVERITIES.filter((s) => summary.data.bySeverity[s]).map((s) => `${summary.data.bySeverity[s]} ${s}`).join(' · ') || 'none open'} />
          <StatTile label="Rollback suggested" value={summary.data.rollbackSuggested} icon={<Undo2 className="size-4" aria-hidden />} hint="sev1 tied to the running release" />
          <StatTile label="Bugs filed from incidents" value={summary.data.bugsFiled} icon={<Bug className="size-4" aria-hidden />} hint="improvement backlog" />
          <StatTile label="MTTR (30 days)" value={summary.data.mttrMinutes === null ? '-' : `${summary.data.mttrMinutes} min`} icon={<Clock className="size-4" aria-hidden />} hint={`${summary.data.resolvedLast30d} resolved`} />
        </div>
      ) : <div className="mb-6"><ErrorPanel error={summary.error} context="monitoring.summary" /></div>}

      <form className="mb-4 flex flex-wrap items-end gap-3" aria-label="Filter incidents">
        <label className="flex flex-col gap-1 text-sm">Project
          <select name="projectId" defaultValue={projectId ?? ''}>
            <option value="">All projects</option>
            {projects.ok ? projects.data.items.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>) : null}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">Environment
          <select name="environmentId" defaultValue={environmentId ?? ''}>
            <option value="">All</option>
            {summary.ok ? summary.data.environments.map((e) => <option key={e.environmentId} value={e.environmentId}>{e.name}{!projectId ? ` (${projectName.get(e.projectId) ?? e.projectId})` : ''}</option>) : null}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">Status
          <select name="status" defaultValue={status ?? ''}><option value="">Not resolved</option>{INCIDENT_STATUSES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}</select>
        </label>
        <label className="flex flex-col gap-1 text-sm">Severity
          <select name="severity" defaultValue={severity ?? ''}><option value="">All</option>{SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}</select>
        </label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="view" value="all" defaultChecked={showAll} />Include resolved</label>
        <button className="btn-secondary">Apply</button>
      </form>

      <div className="space-y-6">
        <Section title="Incidents" id="incidents">
          {!incidents.ok ? <ErrorPanel error={incidents.error} context="monitoring.incidents" /> : incidents.data.items.length === 0 ? (
            <Empty>No incidents{status || severity || environmentId ? ' match these filters' : showAll ? '' : ' open right now'}. Signals arrive from Alertmanager, Sentry, generic JSON webhooks and the environment health probe (see docs/modules/monitoring.md).</Empty>
          ) : (
            <TableWrap label="Incidents">
              <table className="tbl">
                <thead><tr><th scope="col">Incident</th><th scope="col">Severity</th><th scope="col">Status</th><th scope="col">Environment</th><th scope="col">Signals</th><th scope="col">Last seen</th><th scope="col">Open for</th><th scope="col">Backlog</th></tr></thead>
                <tbody>
                  {incidents.data.items.map((i) => (
                    <tr key={i.incidentId}>
                      <td>
                        <Link href={`/monitoring/${encodeURIComponent(i.incidentId)}`} className="font-medium">{i.title}</Link>
                        <div className="muted text-xs">{humanize(i.classification)} · {humanize(i.source)}{i.rollbackSuggested ? <> · <Badge value="rollback" tone="bad" label="Rollback suggested" /></> : null}</div>
                      </td>
                      <td><Badge value={i.severity} tone={severityTone(i.severity)} label={i.severity} /></td>
                      <td><Badge value={i.status} tone={incidentTone(i.status)} /></td>
                      <td>{i.environmentName ?? <span className="muted">-</span>}</td>
                      <td className="tabular-nums">{i.signalCount}</td>
                      <td><Time iso={i.lastSeenAt} /></td>
                      <td className="tabular-nums">{since(i.firstSeenAt, i.resolvedAt)}</td>
                      <td>{i.bugWorkItemId ? <Link href={`/work/${encodeURIComponent(i.bugWorkItemId)}`} className="mono text-xs">{i.bugWorkItemId}</Link> : <span className="muted">-</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
          )}
          {incidents.ok && incidents.data.nextCursor ? <p className="mt-3 text-sm"><Link href={`/monitoring${withParams(sp, { cursor: incidents.data.nextCursor })}`}>More incidents →</Link></p> : null}
        </Section>

        <Section title="Environment health" id="health">
          {!summary.ok ? null : summary.data.environments.length === 0 ? <Empty>No environments yet. Define them under <Link href="/deployments/environments">Deployments</Link>; a <code>healthUrl</code> in the target config enables the health probe.</Empty> : (
            <TableWrap label="Environment health">
              <table className="tbl">
                <thead><tr><th scope="col">Environment</th><th scope="col">Health</th><th scope="col">Checked</th><th scope="col">Probe</th><th scope="col">Active incidents</th></tr></thead>
                <tbody>
                  {summary.data.environments.map((e) => (
                    <tr key={e.environmentId}>
                      <td>{e.name} <span className="muted text-xs">{humanize(e.kind)}{!projectId ? ` · ${projectName.get(e.projectId) ?? e.projectId}` : ''}</span></td>
                      <td><Badge value={e.healthStatus} tone={healthTone(e.healthStatus)} /></td>
                      <td><Time iso={e.healthCheckedAt} /></td>
                      <td>{e.monitored ? 'health URL polled' : <span className="muted">no health URL</span>}</td>
                      <td className="tabular-nums">{e.activeIncidents ? <Link href={`/monitoring${withParams(sp, { environmentId: e.environmentId, cursor: undefined })}`}>{e.activeIncidents}</Link> : 0}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
          )}
        </Section>
      </div>
    </>
  );
}
