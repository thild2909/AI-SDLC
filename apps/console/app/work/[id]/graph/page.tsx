import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { ErrorPanel } from '@/components/ui';
import { LineageGraphView } from '@/components/work/lineage-graph-view';
import { settle } from '@/lib/errors';
import { humanize } from '@/lib/format';
import { api } from '@/lib/server/trpc';
import { badgeClass } from '@/lib/status';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Lineage graph' };

/** Full-bleed lineage graph of one story (spec: docs/superpowers/specs/2026-12-02-work-item-lineage-graph-design.md). */
export default async function WorkItemGraphPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const client = await api();
  const wi = await settle(client.workItems.get.query({ id }));
  const back = `/work/${encodeURIComponent(id)}`;
  if (!wi.ok) {
    if (wi.error.code === 'NOT_FOUND') notFound();
    return <div className="p-6"><ErrorPanel error={wi.error} context="workItems.get" /></div>;
  }
  if (wi.data.level !== 'story') redirect(`/backlog/${encodeURIComponent(id)}`);
  const w = wi.data;
  return (
    <div className="flex h-full min-h-[calc(100dvh-3rem)] flex-col md:min-h-dvh">
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-page px-4 py-3 sm:px-6 dark:border-line-dark dark:bg-page-dark">
        <Link href={back} className="btn-ghost !p-1.5" aria-label="Back to work item"><ArrowLeft className="size-4" aria-hidden /></Link>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-base font-semibold">{w.title}</h1>
          <p className="muted text-xs">Lineage graph · spec → plan → tasks → evidence → approvals → releases</p>
        </div>
        <span className={`rounded-md px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${badgeClass(w.status)}`}>{humanize(w.status)}</span>
      </header>
      <LineageGraphView workItemId={w.workItemId} />
    </div>
  );
}
