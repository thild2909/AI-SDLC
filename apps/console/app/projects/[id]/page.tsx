import Link from 'next/link';
import { notFound } from 'next/navigation';
import { AddRepositoryForm } from '@/components/projects/forms';
import { Badge, ErrorPanel, KeyValues, Level, Mono, PageHeader, Section, Time } from '@/components/ui';
import { canManageProjects } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Project' };

export default async function ProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [p, session] = await Promise.all([api().then((c) => settle(c.projects.get.query({ id }))), getSession()]);
  if (!p.ok) {
    if (p.error.code === 'NOT_FOUND') notFound();
    return <><PageHeader title="Project" subtitle={<Mono>{id}</Mono>} /><ErrorPanel error={p.error} context="projects.get" /></>;
  }
  return (
    <>
      <PageHeader title={p.data.name} subtitle={<Mono>{p.data.projectId}</Mono>} actions={<Link href={`/work/new?projectId=${encodeURIComponent(p.data.projectId)}`} className="btn no-underline hover:no-underline">New work item</Link>} />
      <div className="space-y-6">
        <Section id="h-p" title="Project">
          <KeyValues items={[
            ['Risk floor', <Level key="r" value={p.data.defaultRiskFloor} />], ['Policy profile', p.data.policyProfile], ['Status', <Badge key="s" value={p.data.status} />], ['Created', <Time key="c" iso={p.data.createdAt} />],
            ['Work items', <Link key="w" href={`/work?projectId=${encodeURIComponent(p.data.projectId)}`}>Open list →</Link>],
            ['KPIs', <Link key="k" href={`/analytics?scope=${encodeURIComponent(`project:${p.data.projectId}`)}`}>Project dashboard →</Link>],
          ]} />
        </Section>
        <Section id="h-r" title="Add repository">
          {canManageProjects(session, p.data.projectId) ? <AddRepositoryForm projectId={p.data.projectId} /> : <p className="muted text-sm">Requires the lead or admin role.</p>}
          <p className="muted mt-2 text-xs">The platform API does not list a project&apos;s repositories yet; added repositories are confirmed inline.</p>
        </Section>
      </div>
    </>
  );
}
