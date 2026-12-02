/** Board card of a work item (project board): risk, key, who holds it, title, owner, last update. */
import Link from 'next/link';
import { formatDateTime, formatRelative, humanize } from '@/lib/format';
import { stageOwner } from '@/lib/work';
import { HolderBadge, OwnerChip } from './agent';
import { RiskIcon, StatusIcon, shortKey } from './icons';

export interface BoardItem { workItemId: string; title: string; kind: string; status: string; riskTier: string; updatedAt: string }

export function BoardCard({ w, href, selected }: { w: BoardItem; href: string; selected: boolean }) {
  const owner = stageOwner(w.status);
  return (
    <Link href={href} scroll={false} title={w.workItemId} aria-current={selected ? 'true' : undefined}
      className={`block rounded-lg border bg-canvas px-3 py-2.5 text-ink no-underline shadow-card transition-colors hover:no-underline dark:bg-canvas-dark dark:text-zinc-100 ${selected
        ? 'border-brand-400 ring-2 ring-brand-500/25 dark:border-brand-500'
        : 'border-line hover:border-zinc-300 dark:border-line-dark dark:hover:border-zinc-600'}`}>
      <div className="flex items-center gap-1.5">
        <RiskIcon tier={w.riskTier} />
        <span className="text-caption tabular-nums text-zinc-500 dark:text-zinc-400">{shortKey(w.workItemId)}</span>
        <span className="ml-auto"><HolderBadge status={w.status} /></span>
      </div>
      <p className="mt-1.5 line-clamp-2 text-body leading-snug font-medium">{w.title}</p>
      <div className="mt-2 flex items-center justify-between gap-2 text-caption text-zinc-500 dark:text-zinc-400">
        {owner.kind !== 'none' ? <OwnerChip owner={owner} /> : <span className="inline-flex items-center gap-1.5"><StatusIcon status={w.status} className="size-3.5" />{humanize(w.kind)}</span>}
        <time dateTime={w.updatedAt} title={formatDateTime(w.updatedAt)} className="shrink-0">{formatRelative(w.updatedAt)}</time>
      </div>
    </Link>
  );
}

