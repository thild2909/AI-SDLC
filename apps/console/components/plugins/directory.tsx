'use client';
/**
 * Plugin directory on the Plugins page: curated Claude plugin / skill repositories and trending GitHub repositories
 * (GET /api/plugins/directory), the category grid, and the detail sheet with "Install" (marketplace add + import).
 */
import { useQuery } from '@tanstack/react-query';
import {
  BadgeCheck, BookOpen, Bot, Braces, Cloud, Code2, Contact, Database, DollarSign, ExternalLink, FileText, Globe, LineChart, ListChecks, Mail,
  Megaphone, NotebookPen, Palette, ShieldCheck, Star, TerminalSquare, Workflow, Wrench, X, type LucideIcon,
} from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import {
  CATEGORIES, CATEGORY_BY_ID, entryLogo, formatStars, githubAvatar, repoOfUrl, repoUrl,
  type CategoryId, type DirectoryAnswer, type DirectoryItem, type TrendingRepo,
} from '@/lib/plugin-directory';
import { DirectoryInstall, useMarketplaces } from './marketplaces';
import { LogoImg } from './plugin-icon';

export const CATEGORY_ICON: Record<CategoryId, LucideIcon> = {
  'ai-agents': Bot, apis: Braces, automation: Workflow, code: Code2, contacts: Contact, databases: Database, design: Palette, email: Mail,
  engineering: Wrench, files: FileText, finance: DollarSign, logs: TerminalSquare, marketing: Megaphone, notes: NotebookPen, docs: BookOpen,
  sales: LineChart, cloud: Cloud, security: ShieldCheck, tickets: ListChecks, websites: Globe,
};

export function useDirectory(category: CategoryId | null) {
  return useQuery({
    queryKey: ['console', 'plugins', 'directory', category ?? 'all'],
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const r = await fetch(`/api/plugins/directory${category ? `?category=${category}` : ''}`, { signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${r.status}`);
      return (await r.json()) as DirectoryAnswer;
    },
  });
}

/** Repositories already added as marketplaces (lower-case `owner/repo`). */
export function useInstalledRepos(): Set<string> {
  const m = useMarketplaces();
  return new Set((m.data?.marketplaces ?? []).map((x) => repoOfUrl(x.sourceUrl)).filter((x): x is string => !!x));
}

const ago = (iso: string | null | undefined) => {
  if (!iso) return null;
  const d = Math.round((Date.now() - Date.parse(iso)) / 86_400_000);
  return d <= 0 ? 'today' : d === 1 ? 'yesterday' : d < 60 ? `${d} days ago` : `${Math.round(d / 30)} months ago`;
};

export function GithubMark({ className = 'size-3' }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" className={className} fill="currentColor" aria-hidden>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

/** One row of the directory (Claude-directory style): logo, name + verified mark, one-line description, kind · repo · stars. */
export function DirectoryRow({ logo, name, official, community, description, kind, repo, stars, installed, onOpen }: {
  logo: string; name: string; official: boolean; community: boolean; description: string; kind: string; repo: string; stars: number | null;
  installed: boolean; onOpen: () => void;
}) {
  return (
    <button type="button" onClick={onOpen} className="group flex w-full items-start gap-3 rounded-lg py-3 text-left">
      <LogoImg src={logo} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate font-medium group-hover:underline">{name}</span>
          {official ? <BadgeCheck className="size-4 shrink-0 text-zinc-400" aria-label="Verified publisher" /> : null}
          {community ? <span className="shrink-0 rounded bg-zinc-100 px-1.5 text-[11px] leading-[18px] text-zinc-600 dark:bg-hover-dark dark:text-zinc-300">Community</span> : null}
          {installed ? <span className="shrink-0 rounded bg-emerald-50 px-1.5 text-[11px] leading-[18px] text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">Installed</span> : null}
        </span>
        <span className="muted block truncate text-sm">{description || '—'}</span>
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400">
          <span className="shrink-0">{kind}</span><span aria-hidden>·</span>
          <GithubMark className="size-3 shrink-0" /><span className="truncate">{repo}</span>
          {stars !== null ? <><span aria-hidden>·</span><span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums"><Star className="size-3" aria-hidden />{formatStars(stars)}</span></> : null}
        </span>
      </span>
    </button>
  );
}

export type DirectorySelection = { type: 'entry'; item: DirectoryItem } | { type: 'repo'; repo: TrendingRepo };

export function EntryGrid({ items, installed, onOpen }: { items: DirectoryItem[]; installed: Set<string>; onOpen: (s: DirectorySelection) => void }) {
  return (
    <ul className="grid gap-x-10 sm:grid-cols-2">
      {items.map((e) => (
        <li key={e.id} className="border-b border-line dark:border-line-dark">
          <DirectoryRow logo={entryLogo(e)} name={e.name} official={e.official} community={!e.official} description={e.description} kind={e.kind} repo={e.repo}
            stars={e.stats?.stars ?? null} installed={installed.has(e.repo.toLowerCase())} onOpen={() => onOpen({ type: 'entry', item: e })} />
        </li>
      ))}
    </ul>
  );
}

export function TrendingGrid({ items, installed, onOpen }: { items: TrendingRepo[]; installed: Set<string>; onOpen: (s: DirectorySelection) => void }) {
  return (
    <ul className="grid gap-x-10 sm:grid-cols-2">
      {items.map((t) => (
        <li key={t.repo} className="border-b border-line dark:border-line-dark">
          <DirectoryRow logo={githubAvatar(t.owner)} name={t.name} official={false} community={false} description={t.description ?? ''} kind="GitHub repository" repo={`${t.owner}/${t.name}`}
            stars={t.stars} installed={installed.has(t.repo)} onOpen={() => onOpen({ type: 'repo', repo: t })} />
        </li>
      ))}
    </ul>
  );
}

export function CategoryGrid({ onPick }: { onPick: (c: CategoryId) => void }) {
  return (
    <ul className="grid grid-cols-2 gap-x-6 gap-y-0.5 sm:grid-cols-3 lg:grid-cols-4">
      {CATEGORIES.map((c) => {
        const I = CATEGORY_ICON[c.id];
        return (
          <li key={c.id}>
            <button type="button" onClick={() => onPick(c.id)} className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-zinc-700 hover:bg-hover hover:text-ink dark:text-zinc-200 dark:hover:bg-hover-dark dark:hover:text-white">
              <I className="size-4 shrink-0 text-zinc-500 dark:text-zinc-400" strokeWidth={1.75} aria-hidden />{c.label}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Side sheet for a directory entry or a trending repository: facts from GitHub and the install / import flow. */
export function DirectorySheet({ sel, canAuthor, canAdmin, onClose, onOpenPlugin, onPickCategory }: {
  sel: DirectorySelection; canAuthor: boolean; canAdmin: boolean; onClose: () => void; onOpenPlugin: (key: string) => void; onPickCategory: (c: CategoryId) => void;
}) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose]);
  const e = sel.type === 'entry' ? sel.item : null;
  const t = sel.type === 'repo' ? sel.repo : null;
  const repo = e ? e.repo : `${t!.owner}/${t!.name}`;
  const stats = e ? e.stats : t;
  const name = e ? e.name : t!.name;
  const description = e ? e.description : t!.description ?? '';
  const facts: [string, ReactNode][] = [
    ['Repository', <a key="r" href={repoUrl(repo)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1"><GithubMark />{repo}<ExternalLink className="size-3" aria-hidden /></a>],
    ...(e ? [['Includes', e.kind] as [string, ReactNode]] : []),
    ...(stats ? [
      ['Stars', <span key="s" className="tabular-nums">{stats.stars.toLocaleString('en-US')}</span>] as [string, ReactNode],
      ['Last push', ago(stats.pushedAt) ?? 'unknown'] as [string, ReactNode],
      ['License', stats.license ?? 'none declared'] as [string, ReactNode],
    ] : [['GitHub', <span key="g" className="muted">live data unavailable</span>] as [string, ReactNode]]),
  ];
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/20" onMouseDown={(ev) => { if (ev.target === ev.currentTarget) onClose(); }}>
      <aside role="dialog" aria-modal="true" aria-label={name} className="scroll-thin flex h-full w-full max-w-xl flex-col overflow-y-auto bg-canvas shadow-xl dark:bg-canvas-dark">
        <div className="flex items-start gap-4 border-b border-line p-6 dark:border-line-dark">
          <LogoImg src={e ? entryLogo(e) : githubAvatar(t!.owner)} size="lg" />
          <div className="min-w-0 flex-1">
            <h2 className="flex items-center gap-1.5 text-xl font-semibold">{name}{e?.official ? <BadgeCheck className="size-5 text-zinc-400" aria-label="Verified publisher" /> : null}</h2>
            <p className="muted text-sm">{e ? (e.official ? 'Verified publisher' : 'Community') : 'Trending on GitHub'}{stats?.archived ? ' · archived' : ''}</p>
          </div>
          <button type="button" className="btn-ghost px-2" onClick={onClose} aria-label="Close"><X className="size-5" aria-hidden /></button>
        </div>
        <div className="space-y-6 p-6 text-sm">
          {description ? <p className="text-[15px] leading-6">{description}</p> : null}
          <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1.5">
            {facts.map(([k, v]) => <div key={k} className="contents"><dt className="muted">{k}</dt><dd className="min-w-0 break-words">{v}</dd></div>)}
          </dl>
          {e?.categories.length ? (
            <ul className="flex flex-wrap gap-1.5" aria-label="Categories">
              {e.categories.map((c) => <li key={c}><button type="button" className="chip !py-1 text-xs" onClick={() => onPickCategory(c)}>{CATEGORY_BY_ID.get(c)?.label ?? c}</button></li>)}
            </ul>
          ) : null}
          <section>
            <h3 className="mb-2 font-medium">Install</h3>
            <DirectoryInstall repo={repo} plugin={e?.plugin} canAuthor={canAuthor} canAdmin={canAdmin} onOpenPlugin={onOpenPlugin} />
          </section>
        </div>
      </aside>
    </div>
  );
}
