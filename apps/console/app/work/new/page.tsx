import Link from 'next/link';
import { CreateWorkItemForm } from '@/components/work/create-form';
import { Empty, ErrorPanel, Notice, PageHeader } from '@/components/ui';
import { canWrite } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { first, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'New work item' };

export default async function NewWorkItem({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const [projects, session] = await Promise.all([api().then((c) => settle(c.projects.list.query())), getSession()]);
  return (
    <>
      <PageHeader title="New work item" subtitle="Intake: the platform assigns a rule-based risk floor and caps autonomy by tier, then submits it to the orchestrator." />
      {!canWrite(session) ? <div className="mb-4"><Notice tone="warn">Your roles ({session?.roles.join(', ') || 'none'}) cannot create work items (member, lead, approver or admin required).</Notice></div> : null}
      {!projects.ok ? <ErrorPanel error={projects.error} context="projects.list" /> : projects.data.items.length === 0 ? (
        <Empty>No projects yet. <Link href="/projects">Create a project first</Link>.</Empty>
      ) : <CreateWorkItemForm projects={projects.data.items.map((p) => ({ id: p.projectId, name: p.name, floor: p.defaultRiskFloor }))} defaultProjectId={first(sp.projectId)} />}
    </>
  );
}
