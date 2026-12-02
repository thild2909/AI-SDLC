import Link from 'next/link';
import { CreateWorkItemForm } from '@/components/work/create-form';
import { BackLink, Empty, ErrorPanel, Notice, PageHeader } from '@/components/ui';
import { canOnAnyProject } from '@/lib/permissions';
import { settle } from '@/lib/errors';
import { LEVELS } from '@/lib/backlog';
import { first, firstOf, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'New work item' };

export default async function NewWorkItem({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const [projects, session] = await Promise.all([api().then((c) => settle(c.projects.list.query())), getSession()]);
  return (
    <>
      <BackLink href="/work" label="Work items" />
      <PageHeader title="New work item" subtitle="Describe the work. The platform sets its risk tier and hands it to the agents." />
      {!canOnAnyProject(session, 'work.write') ? <div className="mb-4"><Notice tone="warn">Your roles ({session?.roles.join(', ') || 'none'}) cannot create work items (member, lead, approver or admin required).</Notice></div> : null}
      {!projects.ok ? <ErrorPanel error={projects.error} context="projects.list" /> : projects.data.items.length === 0 ? (
        <Empty>No projects yet. <Link href="/projects">Create a project first</Link>.</Empty>
      ) : <CreateWorkItemForm projects={projects.data.items.map((p) => ({ id: p.projectId, name: p.name, floor: p.defaultRiskFloor }))} defaultProjectId={first(sp.projectId)}
        defaultLevel={firstOf(sp.level, LEVELS)} defaultParentId={first(sp.parent)} />}
    </>
  );
}
