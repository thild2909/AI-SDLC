import Link from 'next/link';
import { CreateReleaseForm } from '@/components/deployments/forms';
import { Empty, ErrorPanel, PageHeader } from '@/components/ui';
import { canWriteRelease } from '@/lib/deployments';
import { settle } from '@/lib/errors';
import { first, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'New release' };

export default async function NewRelease({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const session = await getSession();
  const client = await api();
  const projects = await settle(client.projects.list.query());
  return (
    <>
      <p className="mb-2 text-sm"><Link href="/deployments">← Deployments</Link></p>
      <PageHeader title="New release" subtitle="Bundle approved work items into a release, then deploy it to an environment." />
      {!canWriteRelease(session?.roles ?? []) ? <Empty>Your role cannot create releases (member, lead, approver or admin required).</Empty>
        : !projects.ok ? <ErrorPanel error={projects.error} context="projects.list" />
          : projects.data.items.length === 0 ? <Empty>No project yet. <Link href="/projects">Create a project</Link> first.</Empty>
            : <div className="card"><CreateReleaseForm projects={projects.data.items.map((p) => ({ projectId: p.projectId, name: p.name }))} projectId={first(sp.projectId) ?? null} /></div>}
    </>
  );
}
