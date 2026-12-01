import Link from 'next/link';
import { ArchiveEnvironmentButton, EnvironmentForm, HealthBadge } from '@/components/deployments/forms';
import { Empty, ErrorPanel, Mono, PageHeader, Section, Time } from '@/components/ui';
import { canManageEnvironments, protectionSummary, type EnvironmentRow } from '@/lib/deployments';
import { settle } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { first, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Environments' };

export default async function Environments({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const projectId = first(sp.projectId);
  const editId = first(sp.edit);
  const session = await getSession();
  const manage = canManageEnvironments(session?.roles ?? []);
  const client = await api();
  const [projects, envs, schemas] = await Promise.all([
    settle(client.projects.list.query()),
    settle(client.deployments.environments.list.query(projectId ? { projectId } : {})),
    settle(client.deployments.targetSchemas.query()),
  ]);
  const projectList = projects.ok ? projects.data.items.map((p) => ({ projectId: p.projectId, name: p.name })) : [];
  const projectName = new Map(projectList.map((p) => [p.projectId, p.name]));
  const byProject = new Map<string, EnvironmentRow[]>();
  if (envs.ok) for (const e of envs.data.items) byProject.set(e.projectId, [...(byProject.get(e.projectId) ?? []), e]);

  return (
    <>
      <p className="mb-2 text-sm"><Link href={`/deployments${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`}>← Deployments</Link></p>
      <PageHeader title="Environments" subtitle="The promotion path of each project (lowest position first), its protection rules and the typed deployment target. Target configuration is JSON validated against the driver's schema stored by the platform." />
      <form className="mb-4 flex flex-wrap items-end gap-3" aria-label="Filter environments">
        <label className="flex flex-col gap-1 text-sm">Project
          <select name="projectId" defaultValue={projectId ?? ''}><option value="">All projects</option>{projectList.map((p) => <option key={p.projectId} value={p.projectId}>{p.name}</option>)}</select>
        </label>
        <button className="btn-secondary">Apply</button>
      </form>
      <div className="space-y-6">
        {!envs.ok ? <ErrorPanel error={envs.error} context="deployments.environments.list" /> : envs.data.items.length === 0 ? <Empty>No environments{projectId ? ' in this project' : ''} yet.</Empty> : [...byProject.entries()].map(([pid, list]) => (
          <Section key={pid} title={`${projectName.get(pid) ?? pid} — promotion path`} id={`p-${pid}`}>
            <ol className="space-y-3">
              {list.map((e) => (
                <li key={e.environmentId} className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p><span className="font-semibold">#{e.position} {e.name}</span> <span className="muted text-sm">{humanize(e.kind)} · driver <Mono>{e.driver}</Mono> · rev {e.revision}</span></p>
                    <div className="flex items-center gap-2"><HealthBadge status={e.healthStatus} />
                      {manage ? <><Link className="btn-ghost" href={`?${new URLSearchParams({ ...(projectId ? { projectId } : {}), edit: e.environmentId }).toString()}#edit-${e.environmentId}`}>Edit</Link><ArchiveEnvironmentButton environmentId={e.environmentId} name={e.name} /></> : null}
                    </div>
                  </div>
                  <p className="muted text-xs">{protectionSummary(e.protection, e.kind)}{e.description ? ` · ${e.description}` : ''} · updated <Time iso={e.updatedAt} /></p>
                  {editId === e.environmentId && manage && schemas.ok ? (
                    <div id={`edit-${e.environmentId}`} className="mt-3 border-t border-zinc-200 pt-3 dark:border-zinc-800"><EnvironmentForm projects={projectList} schemas={schemas.data} env={e} /></div>
                  ) : null}
                </li>
              ))}
            </ol>
          </Section>
        ))}
        {manage ? (
          <Section title="New environment" id="new-env">
            {!schemas.ok ? <ErrorPanel error={schemas.error} context="deployments.targetSchemas" /> : projectList.length === 0 ? <Empty>Create a project first.</Empty>
              : <EnvironmentForm projects={projectList} schemas={schemas.data} defaultProjectId={projectId ?? null} />}
          </Section>
        ) : <p className="muted text-sm">Only leads and admins can create or change environments.</p>}
      </div>
    </>
  );
}
