import Link from 'next/link';
import { CreateProjectForm } from '@/components/projects/forms';
import { Badge, Empty, ErrorPanel, Level, PageHeader, Section, TableWrap, Time } from '@/components/ui';
import { canManageProjects } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Projects' };

export default async function Projects() {
  const [list, session] = await Promise.all([api().then((c) => settle(c.projects.list.query())), getSession()]);
  return (
    <>
      <PageHeader title="Projects" />
      <div className="space-y-6">
        {!list.ok ? <ErrorPanel error={list.error} context="projects.list" /> : list.data.items.length === 0 ? <Empty>No projects yet.</Empty> : (
          <div className="card">
            <TableWrap label="Projects">
              <table className="tbl">
                <thead><tr><th scope="col">Name</th><th scope="col">Id</th><th scope="col">Risk floor</th><th scope="col">Policy profile</th><th scope="col">Status</th><th scope="col">Created</th></tr></thead>
                <tbody>{list.data.items.map((p) => (
                  <tr key={p.projectId}>
                    <td><Link href={`/projects/${encodeURIComponent(p.projectId)}`} className="font-medium">{p.name}</Link></td>
                    <td className="mono">{p.projectId}</td><td><Level value={p.defaultRiskFloor} /></td><td>{p.policyProfile}</td><td><Badge value={p.status} /></td><td><Time iso={p.createdAt} /></td>
                  </tr>
                ))}</tbody>
              </table>
            </TableWrap>
          </div>
        )}
        {canManageProjects(session) ? <Section id="h-new" title="Create project"><CreateProjectForm /></Section> : <p className="muted text-sm">Creating projects requires the lead or admin role.</p>}
      </div>
    </>
  );
}
