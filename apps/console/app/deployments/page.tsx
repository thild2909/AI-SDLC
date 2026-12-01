import { Plus, Rocket, Server } from 'lucide-react';
import Link from 'next/link';
import { ModuleHeader } from '@/components/module-page';
import { Badge, Empty, ErrorPanel, Level, Mono, Section, TableWrap, Time } from '@/components/ui';
import { HealthBadge } from '@/components/deployments/forms';
import { canManageEnvironments, canWriteRelease, deployTone, duration, protectionSummary, RELEASE_STATUSES } from '@/lib/deployments';
import { settle } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { first, firstOf, withParams, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Deployments' };

export default async function Deployments({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const client = await api();
  const session = await getSession();
  const roles = session?.roles ?? [];
  const projects = await settle(client.projects.list.query());
  const projectId = first(sp.projectId) ?? (projects.ok && projects.data.items.length === 1 ? projects.data.items[0]!.projectId : undefined);
  const status = firstOf(sp.status, RELEASE_STATUSES);
  const cursor = first(sp.cursor);
  const q = projectId ? { projectId } : {};
  const [board, releases, history] = await Promise.all([
    settle(client.deployments.board.query(q)),
    settle(client.deployments.releases.list.query({ ...q, ...(status ? { status } : {}), ...(cursor ? { cursor } : {}), limit: 25 })),
    settle(client.deployments.deployments.list.query({ ...q, limit: 15 })),
  ]);
  const projectName = new Map(projects.ok ? projects.data.items.map((p) => [p.projectId, p.name]) : []);

  return (
    <>
      <ModuleHeader layer="Engineering Workspace" title="Deployments" Icon={Rocket}
        subtitle="What runs where, releases and their history. Each run is a durable release workflow: pre-checks, human approval, deploy, production verification, automatic rollback."
        actions={<>
          {canWriteRelease(roles) ? <Link href={`/deployments/releases/new${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`} className="btn no-underline hover:no-underline"><Plus className="size-4" aria-hidden />New release</Link> : null}
          <Link href={`/deployments/environments${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`} className="btn-secondary"><Server className="size-4" aria-hidden />{canManageEnvironments(roles) ? 'Manage environments' : 'Environments'}</Link>
        </>} />

      <form className="mb-4 flex flex-wrap items-end gap-3" aria-label="Filter deployments">
        <label className="flex flex-col gap-1 text-sm">Project
          <select name="projectId" defaultValue={projectId ?? ''}>
            <option value="">All projects</option>
            {projects.ok ? projects.data.items.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>) : null}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">Release status
          <select name="status" defaultValue={status ?? ''}><option value="">All</option>{RELEASE_STATUSES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}</select>
        </label>
        <button className="btn-secondary">Apply</button>
      </form>

      <div className="space-y-6">
        <Section title="Environments" id="board">
          {!board.ok ? <ErrorPanel error={board.error} context="deployments.board" /> : board.data.environments.length === 0 ? (
            <Empty>No environments yet. {canManageEnvironments(roles) ? <Link href="/deployments/environments">Create the promotion path</Link> : 'A lead or admin defines them'} (for example development → staging → production).</Empty>
          ) : (
            <ol className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" aria-label="Environments in promotion order">
              {board.data.environments.map(({ environment: e, current, active, last, freeze }) => (
                <li key={e.environmentId} className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="font-semibold">{e.name} <span className="muted text-xs font-normal">#{e.position} · {humanize(e.kind)}</span></p>
                      {!projectId ? <p className="muted text-xs">{projectName.get(e.projectId) ?? e.projectId}</p> : null}
                    </div>
                    <HealthBadge status={e.healthStatus} />
                  </div>
                  <dl className="mt-2 space-y-1 text-sm">
                    <div className="flex gap-2"><dt className="muted w-20 shrink-0">Running</dt><dd>{current ? <><Link href={`/deployments/releases/${encodeURIComponent(current.releaseId)}`} className="font-mono font-medium">{current.version}</Link> <span className="muted">since <Time iso={current.deployedAt} /></span></> : <span className="muted">nothing deployed</span>}</dd></div>
                    <div className="flex gap-2"><dt className="muted w-20 shrink-0">In flight</dt><dd>{active ? <><Link href={`/deployments/releases/${encodeURIComponent(active.releaseId)}`} className="font-mono">{active.version}</Link> <Badge value={active.status} tone={deployTone(active.status)} /></> : <span className="muted">—</span>}</dd></div>
                    <div className="flex gap-2"><dt className="muted w-20 shrink-0">Last run</dt><dd>{last ? <><Link href={`/deployments/runs/${encodeURIComponent(last.deploymentId)}`}>{last.kind} {last.version}</Link> <Badge value={last.status} tone={deployTone(last.status)} /></> : <span className="muted">—</span>}</dd></div>
                    <div className="flex gap-2"><dt className="muted w-20 shrink-0">Health</dt><dd className="text-xs">{e.healthCheckedAt ? <>checked <Time iso={e.healthCheckedAt} /> ({String((e.healthDetail as { source?: string }).source ?? 'verification').replace(/_/g, ' ')})</> : <span className="muted">not checked yet</span>}</dd></div>
                  </dl>
                  <p className="muted mt-2 text-xs">{protectionSummary(e.protection, e.kind)} · driver <Mono>{e.driver}</Mono></p>
                  {freeze.frozen ? <p className="mt-1 text-xs"><Badge value="frozen" tone="warn" label={`Frozen until ${freeze.until?.slice(0, 16).replace('T', ' ')} UTC`} /> <span className="muted">{freeze.reasons.join(', ')}</span></p> : null}
                </li>
              ))}
            </ol>
          )}
        </Section>

        <Section title="Releases" id="releases">
          {!releases.ok ? <ErrorPanel error={releases.error} context="deployments.releases.list" /> : releases.data.items.length === 0 ? (
            <Empty>No releases{status ? ` with status ${humanize(status)}` : ''}. {canWriteRelease(roles) ? <Link href="/deployments/releases/new">Create one from release-approved work items</Link> : null}</Empty>
          ) : (
            <TableWrap label="Releases">
              <table className="tbl">
                <thead><tr><th scope="col">Version</th><th scope="col">Status</th><th scope="col">Tier</th><th scope="col">Work items</th><th scope="col">Target</th><th scope="col">Running on</th><th scope="col">Created</th></tr></thead>
                <tbody>
                  {releases.data.items.map((r) => (
                    <tr key={r.releaseId}>
                      <td><Link href={`/deployments/releases/${encodeURIComponent(r.releaseId)}`} className="font-mono font-medium">{r.version}</Link><div className="muted text-xs">{r.title}</div></td>
                      <td><Badge value={r.status} tone={deployTone(r.status)} />{r.statusReason ? <div className="muted max-w-xs truncate text-xs" title={r.statusReason}>{r.statusReason}</div> : null}</td>
                      <td><Level value={r.maxTier} /></td>
                      <td className="tabular-nums">{r.workItemCount}</td>
                      <td>{r.environmentName ?? <span className="muted">—</span>}{r.deploymentStatus ? <div><Badge value={r.deploymentStatus} tone={deployTone(r.deploymentStatus)} /></div> : null}</td>
                      <td>{r.runningOn.length ? r.runningOn.map((e) => e.name).join(', ') : <span className="muted">—</span>}</td>
                      <td><Time iso={r.createdAt} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableWrap>
          )}
          {releases.ok && releases.data.nextCursor ? <p className="mt-3 text-sm"><Link href={`/deployments${withParams(sp, { cursor: releases.data.nextCursor })}`}>Older releases →</Link></p> : null}
        </Section>

        <Section title="Deployment history" id="history">
          {!history.ok ? <ErrorPanel error={history.error} context="deployments.deployments.list" /> : history.data.items.length === 0 ? <Empty>No deployment has run yet.</Empty> : (
            <TableWrap label="Deployment history">
              <table className="tbl">
                <thead><tr><th scope="col">Run</th><th scope="col">Environment</th><th scope="col">Version</th><th scope="col">Status</th><th scope="col">Driver</th><th scope="col">Started</th><th scope="col">Duration</th></tr></thead>
                <tbody>
                  {history.data.items.map((d) => (
                    <tr key={d.deploymentId}>
                      <td><Link href={`/deployments/runs/${encodeURIComponent(d.deploymentId)}`} className="mono">{d.deploymentId}</Link><div className="muted text-xs">{d.kind}</div></td>
                      <td>{d.environmentName}</td>
                      <td><Link href={`/deployments/releases/${encodeURIComponent(d.releaseId)}`} className="font-mono">{d.version}</Link></td>
                      <td><Badge value={d.status} tone={deployTone(d.status)} />{d.error ? <div className="max-w-xs truncate text-xs text-red-700 dark:text-red-300" title={d.error}>{d.error}</div> : null}</td>
                      <td><Mono>{d.driver}</Mono></td>
                      <td><Time iso={d.startedAt ?? d.createdAt} /></td>
                      <td className="tabular-nums">{duration(d.startedAt, d.finishedAt)}</td>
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
