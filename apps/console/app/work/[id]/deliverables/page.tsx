import { DeliverablesPane } from '@/components/deliverables/pane';
import { BackLink } from '@/components/ui';
import { first, type SearchParams } from '@/lib/params';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Deliverables' };

/** Full-page view of a work item's SDLC deliverables (the Workspace preview pane; `?kind=` opens one record — share links). */
export default async function WorkItemDeliverablesPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const { id } = await params;
  const kind = first((await searchParams).kind);
  return (
    <div className="flex h-[calc(100dvh-3rem)] flex-col md:h-dvh">
      <div className="shrink-0 px-4 pt-3"><BackLink href={`/work/${encodeURIComponent(id)}`} label="Work item" /></div>
      <div className="flex min-h-0 flex-1"><DeliverablesPane workItemIds={[id]} initialKind={kind && /^[a-z_]{2,40}$/.test(kind) ? kind : undefined} /></div>
    </div>
  );
}
