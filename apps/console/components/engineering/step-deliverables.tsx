'use client';
/**
 * Deliverables of one SDLC step on the step page (/engineering/<step>): the step's latest confirmed version — the newest
 * work item that completed the step (its gate approved) with records — one tab per document (Business Requirements,
 * Functional Requirements, …), read in place with the same viewer as
 * the Workspace preview (components/deliverables/viewer.tsx). "Open full view" goes to the work item's deliverables page.
 */
import { BadgeCheck, ExternalLink, FileText } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { DeliverableBody, type DeliverableView } from '@/components/deliverables/viewer';
import { download } from '@/components/deliverables/pane';
import { DELIVERABLE_TITLE, STATE_LABEL, type DeliverableState } from '@/lib/deliverables';
import { describeError } from '@/lib/errors';
import { formatRelative, humanize } from '@/lib/format';
import { trpc } from '@/lib/trpc/react';

export interface StepWorkItem { workItemId: string; title: string; shortKey: string; completedAt: string }

const DOT: Record<string, string> = {
  ready: 'bg-emerald-500 dark:bg-emerald-400', pending: 'bg-zinc-300 dark:bg-zinc-600', missing: 'bg-amber-500 dark:bg-amber-400', not_applicable: 'bg-transparent ring-1 ring-zinc-300 dark:ring-zinc-600',
};

export function StepDeliverables({ step, kinds, workItems, initialKind }: {
  step: number; kinds: { kind: string; title: string }[]; workItems: StepWorkItem[]; initialKind?: string | undefined;
}) {
  // `workItems`: those that completed this step (its person gate approved), newest first. The step's finished version is
  // the newest of them that has records for this step; the first 20 are looked at.
  const ids = useMemo(() => workItems.slice(0, 20).map((w) => w.workItemId), [workItems]);
  const summary = trpc.deliverables.summary.useQuery({ workItemIds: ids }, { enabled: ids.length > 0, staleTime: 30_000, retry: false });
  const source = useMemo(() => {
    const ready = new Map<string, number>();
    for (const x of (summary.data?.items ?? []) as { workItemId: string; steps: { step: number; ready: number }[] }[]) {
      ready.set(x.workItemId, x.steps.find((y) => y.step === step)?.ready ?? 0);
    }
    return workItems.slice(0, 20).find((w) => (ready.get(w.workItemId) ?? 0) > 0) ?? null;
  }, [summary.data, workItems, step]);
  const wi = source?.workItemId ?? '';
  const [kind, setKind] = useState(initialKind && kinds.some((k) => k.kind === initialKind) ? initialKind : kinds[0]?.kind ?? '');
  const detail = trpc.deliverables.forWorkItem.useQuery({ workItemId: wi }, { enabled: !!wi, refetchInterval: 20_000, retry: false });

  const items: DeliverableView[] = useMemo(() => {
    const st = (detail.data?.steps as { step: number; items: DeliverableView[] }[] | undefined)?.find((s) => s.step === step);
    return kinds.map((k) => st?.items.find((i) => i.kind === k.kind) ?? { kind: k.kind, state: 'pending' });
  }, [detail.data, step, kinds]);
  const item = items.find((i) => i.kind === kind) ?? items[0];
  const title = item ? item.title ?? kinds.find((k) => k.kind === item.kind)?.title ?? DELIVERABLE_TITLE[item.kind] ?? item.kind : '';
  const meta = item && item.state === 'ready' ? [item.version ? `v${item.version}` : null, item.status ? humanize(item.status) : null, item.producedBy ? `by ${item.producedBy}` : null,
    item.updatedAt ? new Date(item.updatedAt).toLocaleString() : null].filter(Boolean).join(' · ') : '';
  const ready = items.filter((i) => i.state === 'ready').length;
  const fullHref = wi ? `/work/${encodeURIComponent(wi)}/deliverables${item ? `?kind=${encodeURIComponent(item.kind)}` : ''}` : null;

  return (
    <section id="deliverables" aria-labelledby="h-step-deliv" className="scroll-mt-6">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 id="h-step-deliv" className="flex items-baseline gap-2 text-body font-semibold">
          Deliverables{source && detail.data ? <span className="text-caption font-normal text-zinc-500 tabular-nums dark:text-zinc-400">{ready} of {kinds.length} ready</span> : null}
        </h2>
        {source ? (
          <p className="flex min-w-0 items-center gap-1.5 text-label text-zinc-500 dark:text-zinc-400">
            <BadgeCheck className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
            <span className="shrink-0">Latest confirmed version, from</span>
            <Link href={`/work/${encodeURIComponent(source.workItemId)}`} title={source.title} className="min-w-0 truncate font-medium text-zinc-700 dark:text-zinc-300">{source.shortKey} · {source.title}</Link>
            <span className="shrink-0" title={new Date(source.completedAt).toLocaleString()}>· {formatRelative(source.completedAt)}</span>
          </p>
        ) : null}
      </div>

      {ids.length && summary.isLoading ? <p className="panel px-5 py-8 text-center text-label text-zinc-500 dark:text-zinc-400">Looking for the latest confirmed version…</p>
        : !source ? (
          <p className="panel px-5 py-8 text-center text-label text-zinc-500 dark:text-zinc-400">
            {summary.error ? `${describeError(summary.error).title}: ${describeError(summary.error).message}` : 'No confirmed version of this step yet. Its documents appear here once a work item completes the step and the requester approves them.'}
          </p>
        ) : (
        <div className="panel overflow-hidden">
          <div role="tablist" aria-label="Documents of this step" className="scroll-thin flex gap-0.5 overflow-x-auto border-b border-line px-2 pt-2 dark:border-line-dark">
            {items.map((i) => {
              const on = i.kind === item?.kind;
              const label = kinds.find((k) => k.kind === i.kind)?.title ?? DELIVERABLE_TITLE[i.kind] ?? i.kind;
              return (
                <button key={i.kind} type="button" role="tab" aria-selected={on} onClick={() => setKind(i.kind)}
                  title={`${label}: ${STATE_LABEL[i.state as DeliverableState] ?? i.state}`}
                  className={`-mb-px flex h-9 shrink-0 items-center gap-1.5 border-b-2 px-2.5 text-label whitespace-nowrap transition-colors ${on ? 'border-ink font-medium text-ink dark:border-zinc-50 dark:text-zinc-50' : 'border-transparent text-zinc-500 hover:text-ink dark:text-zinc-400 dark:hover:text-zinc-50'}`}>
                  <span className={`size-1.5 shrink-0 rounded-full ${DOT[i.state] ?? DOT.pending}`} aria-hidden />{label}
                </button>
              );
            })}
          </div>

          <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line px-4 py-1.5 text-caption text-zinc-500 dark:border-line-dark dark:text-zinc-400">
            <FileText className="size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{meta || (item ? STATE_LABEL[item.state as DeliverableState] ?? item.state : '')}</span>
            {fullHref ? <Link href={fullHref} className="inline-flex items-center gap-1 font-medium text-zinc-700 no-underline hover:text-ink hover:no-underline dark:text-zinc-300 dark:hover:text-zinc-50">Open full view<ExternalLink className="size-3" aria-hidden /></Link> : null}
          </div>

          <div role="tabpanel" aria-label={title} className="h-[min(640px,70vh)] min-h-80 overflow-hidden">
            {detail.isLoading ? <p className="muted p-6 text-sm">Loading the documents…</p>
              : detail.error ? <p className="p-6 text-sm text-red-700 dark:text-red-300">{describeError(detail.error).title}: {describeError(detail.error).message}</p>
                : item ? <DeliverableBody key={`${wi}:${item.kind}:${item.version ?? 0}`} d={item} title={title} meta={meta || undefined} outlineOpen={false}
                  onDownloadScreen={(s) => download(`${wi}-${item.kind}-${s.id}.html`, s.html)} /> : null}
          </div>
        </div>
      )}
    </section>
  );
}
