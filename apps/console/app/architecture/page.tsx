import { Network } from 'lucide-react';
import { ArchitectureWorkspace } from '@/components/architecture/workspace';
import { ModuleHeader } from '@/components/module-page';
import { ErrorPanel } from '@/components/ui';
import { canApprove, canWrite } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { first, firstOf, type SearchParams } from '@/lib/params';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Architecture' };

export default async function Architecture({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const [projects, session] = await Promise.all([api().then((c) => settle(c.projects.list.query())), getSession()]);
  return (
    <>
      <ModuleHeader layer="Engineering Workspace" title="Architecture & Diagrams" Icon={Network}
        subtitle="System designs per project — C4, sequence, data-flow, ERD and API diagrams with immutable versions, visual diffs, decisions (ADRs) and links to the real source code. Generated from the repository or drafted by the Architect Agent." />
      {!projects.ok ? <ErrorPanel error={projects.error} context="projects.list" /> : (
        <ArchitectureWorkspace
          projects={projects.data.items.map((p) => ({ projectId: p.projectId, name: p.name }))}
          roles={{ canWrite: canWrite(session), canApprove: canApprove(session) }}
          init={{
            projectId: first(sp.project) ?? null, documentId: first(sp.doc) ?? null, adrId: first(sp.adr) ?? null,
            tab: firstOf(sp.tab, ['documents', 'adrs'] as const) ?? (first(sp.adr) ? 'adrs' : 'documents'), workItemId: first(sp.wi) ?? null,
          }}
        />
      )}
    </>
  );
}
