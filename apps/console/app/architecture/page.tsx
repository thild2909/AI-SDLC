import { ArchitectureWorkspace } from '@/components/architecture/workspace';
import { ErrorPanel } from '@/components/ui';
import { canApprove, canWrite } from '@/lib/auth';
import { settle } from '@/lib/errors';
import { first, firstOf, type SearchParams } from '@/lib/params';
import { scopedProjectId } from '@/lib/server/project-scope';
import { getSession } from '@/lib/server/session';
import { api } from '@/lib/server/trpc';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Architecture' };

export default async function Architecture({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const [projects, session] = await Promise.all([api().then((c) => settle(c.projects.list.query())), getSession()]);
  return (
    <>
      <header className="mb-6">
        <h1>Architecture</h1>
        <p className="muted mt-1 max-w-[68ch] text-sm">Diagrams and design decisions for each project, versioned and linked to the code they describe.</p>
      </header>
      {!projects.ok ? <ErrorPanel error={projects.error} context="projects.list" /> : (
        <ArchitectureWorkspace
          projects={projects.data.items.map((p) => ({ projectId: p.projectId, name: p.name }))}
          roles={{ canWrite: canWrite(session), canApprove: canApprove(session) }}
          init={{
            projectId: first(sp.project) ?? (await scopedProjectId(sp)) ?? null, documentId: first(sp.doc) ?? null, adrId: first(sp.adr) ?? null,
            tab: firstOf(sp.tab, ['documents', 'adrs'] as const) ?? (first(sp.adr) ? 'adrs' : 'documents'), workItemId: first(sp.wi) ?? null,
          }}
        />
      )}
    </>
  );
}
