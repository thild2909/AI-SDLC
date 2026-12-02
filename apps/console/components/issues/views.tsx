/**
 * Work items as an issue tracker: a list grouped by stage (sticky group headers, 36px rows) and a board (one column per
 * stage). Server-rendered; groups fold with <details> so they work without JavaScript.
 */
import { CircleHelp, Plus } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { formatDateTime, formatRelative, humanize } from '@/lib/format';
import { HUMAN_GATES, STAGE_LABEL, UNCLEAR_AMBIGUITY, type WorkStatus } from '@/lib/work';
import { RiskIcon, StatusIcon, shortKey } from './icons';

export interface IssueItem {
  workItemId: string; title: string; description: string; kind: string; status: string; riskTier: string; autonomy: string;
  projectId: string; ambiguityScore?: number | null | undefined; updatedAt: string;
}
export interface IssueGroup { status: WorkStatus; items: IssueItem[] }

const href = (w: IssueItem) => `/work/${encodeURIComponent(w.workItemId)}`;
const unclear = (w: IssueItem) => w.ambiguityScore != null && w.ambiguityScore >= UNCLEAR_AMBIGUITY && ['intake', 'discovery', 'clarifying'].includes(w.status);

function NeedsYou() {
  return <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-orange-500/10 px-1.5 text-micro font-medium text-orange-700 dark:bg-orange-400/15 dark:text-orange-300">Needs you</span>;
}
function Unclear() {
  return <span className="inline-flex shrink-0 items-center gap-1 text-caption text-amber-700 dark:text-amber-400" title="The request is still unclear: agents will ask questions"><CircleHelp className="size-3" aria-hidden />Unclear</span>;
}
function ProjectPill({ name }: { name: string }) {
  return <span className="inline-flex h-5 max-w-[160px] items-center truncate rounded-full bg-zinc-100 px-1.5 text-micro text-zinc-600 dark:bg-white/[0.08] dark:text-zinc-300">{name}</span>;
}

/** Group header (status icon, label, count, add) used by the list and the board. */
export function StatusHeading({ status, count }: { status: string; count: number }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <StatusIcon status={status} className="size-3.5" />
      <span className="truncate text-caption font-semibold">{(STAGE_LABEL as Record<string, string>)[status] ?? humanize(status)}</span>
      <span className="text-caption tabular-nums text-zinc-500 dark:text-zinc-400">{count}</span>
    </span>
  );
}

export function IssueList({ groups, projectName, createHref, emptyGroups = false }: {
  groups: IssueGroup[]; projectName: (id: string) => string; createHref?: string; emptyGroups?: boolean;
}) {
  return (
    <div className="space-y-1">
      {groups.filter((g) => emptyGroups || g.items.length > 0).map((g) => (
        <details key={g.status} open={g.items.length > 0} className="group/g">
          <summary className="sticky top-0 z-10 flex h-10 cursor-pointer list-none items-center gap-2 rounded-lg bg-zinc-100/80 px-3 backdrop-blur-sm transition-colors hover:bg-zinc-100 dark:bg-white/[0.05] dark:hover:bg-white/[0.08] [&::-webkit-details-marker]:hidden">
            <svg viewBox="0 0 16 16" className="size-3.5 shrink-0 text-zinc-400 transition-transform group-open/g:rotate-90" aria-hidden><path d="m6 4 4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" /></svg>
            <StatusHeading status={g.status} count={g.items.length} />
            {HUMAN_GATES.has(g.status) && g.items.length ? <span className="text-caption text-orange-700 dark:text-orange-300">· waiting on a person</span> : null}
            {createHref ? <Link href={createHref} className="btn-ghost ml-auto !size-6 !p-0 opacity-0 group-hover/g:opacity-100 focus-visible:opacity-100" aria-label="New work item" title="New work item"><Plus className="size-3.5" aria-hidden /></Link> : null}
          </summary>
          {g.items.length === 0 ? <p className="py-6 text-center text-caption text-zinc-500 dark:text-zinc-400">No work items</p> : (
            <ul className="py-0.5">
              {g.items.map((w) => (
                <li key={w.workItemId}>
                  <Link href={href(w)} title={w.workItemId}
                    className="group flex h-9 items-center gap-2 rounded-md px-3 text-body text-ink no-underline transition-colors hover:bg-hover hover:no-underline dark:text-zinc-100 dark:hover:bg-hover-dark">
                    <RiskIcon tier={w.riskTier} />
                    <span className="w-16 shrink-0 text-caption tabular-nums text-zinc-500 dark:text-zinc-400">{shortKey(w.workItemId)}</span>
                    <StatusIcon status={w.status} />
                    <span className="min-w-0 truncate font-medium">{w.title}</span>
                    {HUMAN_GATES.has(w.status) ? <NeedsYou /> : null}
                    {unclear(w) ? <Unclear /> : null}
                    <span className="ml-auto flex shrink-0 items-center gap-3 pl-3">
                      <span className="hidden text-caption text-zinc-500 sm:inline dark:text-zinc-400">{humanize(w.kind)}</span>
                      <span className="hidden md:inline-flex"><ProjectPill name={projectName(w.projectId)} /></span>
                      <time dateTime={w.updatedAt} title={formatDateTime(w.updatedAt)} className="w-16 text-right text-caption text-zinc-500 tabular-nums dark:text-zinc-400">{formatRelative(w.updatedAt)}</time>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </details>
      ))}
    </div>
  );
}

export function IssueBoard({ groups, projectName, createHref }: {
  groups: IssueGroup[]; projectName: (id: string) => string; createHref?: string;
}) {
  return (
    <div className="-mx-4 flex gap-3 overflow-x-auto px-4 pb-3 sm:-mx-6 sm:px-6 md:-mx-8 md:px-8" role="region" aria-label="Board" tabIndex={0}>
      {groups.map((g) => (
        <section key={g.status} aria-label={STAGE_LABEL[g.status]} className="flex w-[280px] shrink-0 flex-col rounded-xl bg-zinc-100/60 p-2 dark:bg-white/[0.03]">
          <header className="mb-2 flex h-7 items-center justify-between gap-2 px-1.5">
            <StatusHeading status={g.status} count={g.items.length} />
            {createHref ? <Link href={createHref} className="btn-ghost !size-6 !p-0" aria-label="New work item" title="New work item"><Plus className="size-3.5" aria-hidden /></Link> : null}
          </header>
          <ul className="flex min-h-[120px] flex-col gap-2">
            {g.items.length === 0 ? <li className="py-8 text-center text-caption text-zinc-500 dark:text-zinc-400">No work items</li> : g.items.map((w) => (
              <li key={w.workItemId}>
                <BoardCard w={w} project={projectName(w.projectId)} />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function BoardCard({ w, project }: { w: IssueItem; project: string }) {
  return (
    <Link href={href(w)} title={w.workItemId}
      className="block rounded-lg border-[0.5px] border-line bg-canvas px-2.5 py-3 text-ink no-underline shadow-card transition-colors hover:border-zinc-300 hover:bg-hover hover:no-underline dark:border-line-dark dark:bg-canvas-dark dark:text-zinc-100 dark:hover:bg-hover-dark">
      <div className="flex items-center gap-1.5">
        <RiskIcon tier={w.riskTier} />
        <span className="text-caption tabular-nums text-zinc-500 dark:text-zinc-400">{shortKey(w.workItemId)}</span>
        {HUMAN_GATES.has(w.status) ? <span className="ml-auto"><NeedsYou /></span> : null}
      </div>
      <p className="mt-1 line-clamp-2 text-body leading-snug font-medium">{w.title}</p>
      {w.description ? <p className="mt-0.5 truncate text-caption text-zinc-500 dark:text-zinc-400">{w.description}</p> : null}
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <ProjectPill name={project} />
        <span className="inline-flex h-5 items-center rounded-full bg-zinc-100 px-1.5 text-micro text-zinc-600 dark:bg-white/[0.08] dark:text-zinc-300">{humanize(w.kind)}</span>
        {unclear(w) ? <Unclear /> : null}
      </div>
      <div className="mt-2 flex items-center justify-between text-caption text-zinc-500 dark:text-zinc-400">
        <span title="Autonomy">{humanize(w.autonomy)}</span>
        <time dateTime={w.updatedAt} title={formatDateTime(w.updatedAt)}>{formatRelative(w.updatedAt)}</time>
      </div>
    </Link>
  );
}

/** Segmented view switcher (List / Board) as links. */
export function ViewSwitch({ items }: { items: { href: string; label: string; icon: ReactNode; active: boolean }[] }) {
  return (
    <nav aria-label="Layout" className="flex rounded-lg bg-zinc-100 p-[3px] dark:bg-white/[0.06]">
      {items.map((v) => (
        <Link key={v.label} href={v.href} aria-current={v.active ? 'page' : undefined} className="pill !h-[22px] !px-2" title={v.label}>
          {v.icon}<span className="sr-only sm:not-sr-only">{v.label}</span>
        </Link>
      ))}
    </nav>
  );
}
