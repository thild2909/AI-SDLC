import Link from 'next/link';
import { RequestForm } from '@/components/project-run/request-form';
import { Badge, Empty, ErrorPanel, PageHeader } from '@/components/ui';
import { canWrite } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { first, type SearchParams } from '@/lib/params';
import { scopedProjectId } from '@/lib/server/project-scope';
import { DECISION_CLASS_TONE, decisionClassLabel, subtypeLabel, type AutonomyMode } from '@/lib/project-run';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Build a product' };

/** "Human as Requester" entry: one plain-language request → the Master Orchestrator runs the whole SDLC. */
export default async function RequestPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const wanted = first(sp.project) ?? await scopedProjectId(sp);
  const client = await api();
  const [projects, policy, session, autonomy] = await Promise.all([
    settle(client.projects.list.query()),
    settle(client.projectRuns.policy.query()),
    getSession(),
    wanted ? settle(client.projectRuns.autonomy.query({ projectId: wanted })) : Promise.resolve(null),
  ]);
  const header = (
    <PageHeader
      title="Build a product"
      subtitle="Describe the whole product you need. The AI team writes the requirements, plans the work, builds, tests and releases it, and asks you only the decisions that are yours to make."
    />
  );
  if (!projects.ok) return <>{header}<ErrorPanel error={projects.error} context="projects.list" /></>;
  const list = projects.data.items.filter((p) => p.status === 'active').map((p) => ({ projectId: p.projectId, name: p.name, canStart: canWrite(session, p.projectId) }));
  const defaultMode: AutonomyMode = autonomy?.ok && autonomy.data.mode === 'requester' ? 'requester' : 'supervised';

  return (
    <>
      {header}
      {!list.length ? (
        <Empty>No active project yet. <Link href="/projects?new=1">Create a project</Link> first; the product is built inside it.</Empty>
      ) : !list.some((p) => p.canStart) ? (
        <Empty>Starting a project run needs the member role (or higher) on a project. Ask a lead to add you.</Empty>
      ) : (
        <div className="max-w-4xl">
          <RequestForm projects={list} initialProjectId={wanted} defaultMode={defaultMode} />
        </div>
      )}

      <details className="mt-12 max-w-4xl">
        <summary className="cursor-pointer text-sm font-medium">Who decides what? (autonomy policy)</summary>
        {!policy.ok ? <div className="mt-3"><ErrorPanel error={policy.error} context="projectRuns.policy" /></div> : (
          <div className="mt-3">
            <p className="muted mb-3 text-sm">Every decision is classified. In Requester mode the &ldquo;Requester mode&rdquo; column applies; in Supervised mode a person decides everything the risk tier requires. Every decision taken by policy is logged on the run page.</p>
            <div className="-mx-4 overflow-x-auto px-4" role="region" aria-label="Autonomy policy" tabIndex={0}>
              <table className="tbl min-w-[640px]">
                <thead><tr><th scope="col">Decision</th><th scope="col">Class</th><th scope="col">Kind</th><th scope="col">Requester mode</th></tr></thead>
                <tbody>
                  {policy.data.table.map((r) => (
                    <tr key={r.action}>
                      <td className="font-mono text-xs">{r.action}</td>
                      <td><Badge value={r.decisionClass} tone={DECISION_CLASS_TONE[r.decisionClass] ?? 'muted'} label={decisionClassLabel(r.decisionClass)} /></td>
                      <td className="text-sm">{r.subtype ? subtypeLabel(r.subtype) : <span className="muted">-</span>}</td>
                      <td className="text-sm">{r.requester}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </details>
    </>
  );
}
