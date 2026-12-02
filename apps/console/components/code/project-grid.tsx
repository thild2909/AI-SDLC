'use client';
import { ArrowUpDown, FolderGit2, Globe, Pin, Search, X } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { formatDateTime, formatRelative } from '@/lib/format';
import { matchesQuery, sortProjects, type CodeProject, type ProjectSort } from '@/lib/code-browser';

const PIN_KEY = 'msn.code.pinned';

/**
 * Projects that have code, as cards (search, sort recent/name, pin to top). Pins are a per-browser preference kept in
 * localStorage; the list itself comes from the server.
 */
export function ProjectGrid({ projects, action }: { projects: CodeProject[]; action?: React.ReactNode }) {
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [sort, setSort] = useState<ProjectSort>('recent');
  const [pinned, setPinned] = useState<Set<string>>(new Set());
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    try { setPinned(new Set(JSON.parse(localStorage.getItem(PIN_KEY) ?? '[]') as string[])); } catch { /* ignore a bad value */ }
  }, []);
  useEffect(() => { if (searching) input.current?.focus(); }, [searching]);

  const togglePin = (id: string) => setPinned((p) => {
    const next = new Set(p);
    if (next.has(id)) next.delete(id); else next.add(id);
    try { localStorage.setItem(PIN_KEY, JSON.stringify([...next])); } catch { /* storage full or blocked */ }
    return next;
  });
  const shown = useMemo(() => sortProjects(projects.filter((p) => matchesQuery(p.name, query)), sort, pinned), [projects, query, sort, pinned]);

  return (
    <>
      <header className="mb-10 flex flex-wrap items-center justify-between gap-4">
        <h1>Code</h1>
        <div className="flex items-center gap-1">
          {searching ? (
            <div className="flex items-center gap-1 rounded-[10px] border border-line bg-canvas px-2 dark:border-line-dark dark:bg-canvas-dark">
              <Search aria-hidden className="size-4 text-zinc-400" />
              <input ref={input} type="search" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') { setQuery(''); setSearching(false); } }}
                placeholder="Search projects" aria-label="Search projects" className="w-48 bg-transparent py-1.5 text-sm outline-none" />
              <button type="button" className="btn-ghost !p-1" aria-label="Close search" onClick={() => { setQuery(''); setSearching(false); }}><X aria-hidden className="size-3.5" /></button>
            </div>
          ) : (
            <button type="button" className="btn-ghost !p-2" aria-label="Search projects" onClick={() => setSearching(true)}><Search aria-hidden className="size-[18px]" /></button>
          )}
          <button type="button" className="btn-ghost !p-2" onClick={() => setSort((s) => (s === 'recent' ? 'name' : 'recent'))}
            aria-label={`Sorted by ${sort === 'recent' ? 'last updated' : 'name'}. Sort by ${sort === 'recent' ? 'name' : 'last updated'}`} title={sort === 'recent' ? 'Sorted by last updated' : 'Sorted by name'}>
            <ArrowUpDown aria-hidden className="size-[18px]" />
          </button>
          {action ? <div className="ml-2">{action}</div> : null}
        </div>
      </header>

      {shown.length === 0 ? (
        <p className="muted py-10 text-center text-sm">No project matches “{query}”.</p>
      ) : (
        <ul className="grid gap-3 md:grid-cols-2" aria-label="Projects with code">
          {shown.map((p) => {
            const isPinned = pinned.has(p.projectId);
            return (
              <li key={p.projectId} className="group relative flex items-center gap-3 rounded-xl bg-zinc-100 px-4 py-3.5 transition-colors hover:bg-zinc-200/70 dark:bg-zinc-800/60 dark:hover:bg-zinc-800">
                <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-lg bg-zinc-200 text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300">
                  <FolderGit2 className="size-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link href={`/reviews/projects/${encodeURIComponent(p.projectId)}`} className="truncate text-sm text-ink no-underline after:absolute after:inset-0 after:rounded-xl hover:no-underline dark:text-zinc-100">{p.name}</Link>
                    {p.waitingForMe ? <span className="rounded-md bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 dark:bg-amber-900/50 dark:text-amber-300">{p.waitingForMe} for your review</span> : null}
                    {p.active ? <span className="rounded-md bg-zinc-200 px-1.5 py-0.5 text-[11px] text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300">{p.active} open</span> : null}
                  </div>
                  <p className="muted mt-0.5 text-[13px]">
                    <time dateTime={p.lastUpdated} title={formatDateTime(p.lastUpdated)}>{formatRelative(p.lastUpdated)}</time>
                    {' · '}{p.changeSets} change set{p.changeSets === 1 ? '' : 's'}
                  </p>
                </div>
                <Link href={`/reviews/projects/${encodeURIComponent(p.projectId)}?view=preview`} aria-label={`Preview ${p.name}`} title="Preview the app"
                  className="relative z-10 grid size-7 shrink-0 place-items-center rounded-md text-zinc-500 no-underline opacity-0 hover:bg-zinc-200 hover:no-underline focus:opacity-100 group-hover:opacity-100 dark:hover:bg-zinc-700">
                  <Globe aria-hidden className="size-4" />
                </Link>
                <button type="button" onClick={() => togglePin(p.projectId)} aria-pressed={isPinned} aria-label={`${isPinned ? 'Unpin' : 'Pin'} ${p.name}`}
                  className={`relative z-10 grid size-7 shrink-0 place-items-center rounded-md transition-opacity ${isPinned ? 'bg-zinc-200 text-ink dark:bg-zinc-700 dark:text-white' : 'text-zinc-500 opacity-0 hover:bg-zinc-200 focus:opacity-100 group-hover:opacity-100 dark:hover:bg-zinc-700'}`}>
                  <Pin aria-hidden className={`size-4 ${isPinned ? 'fill-current' : ''}`} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
