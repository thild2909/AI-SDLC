'use client';
/**
 * The /chats page body (Claude-style "Chats"): every conversation of this user kept in this browser (store.ts), grouped
 * by date, searchable (title + message text, accent-insensitive), filterable by project. Each row opens the conversation
 * in the workspace and has the same "⋯" menu as the workspace chats column (Rename, Move to project, Delete).
 */
import { Loader2, MessageSquare, MessageSquarePlus, Search, X } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { cleanTitle, filterHistory, groupHistory, type HistoryItem } from '@/lib/chat-history';
import { formatDateTime, formatRelative } from '@/lib/format';
import { RenameField, RowMenu, ThreadMenu } from './recents';
import type { ThreadPatch } from './store';
import type { Thread } from './types';

/** Project filter: all, outside any project, or one project. */
const ALL = '*';
const PREVIEW_CHARS = 180;

interface Props {
  threads: Thread[];
  projects: { projectId: string; name: string }[];
  /** The project list is still loading: names are not "unknown" yet. */
  projectsLoading?: boolean;
  onOpenFirst: (id: string) => void;
  onPatch: (id: string, patch: ThreadPatch) => void;
  onDelete: (id: string) => void;
}

const openHref = (id: string) => `/workspace?t=${encodeURIComponent(id)}`;

/** Markdown marks off, one line: messages are markdown, a preview is plain text. */
const plain = (s: string) => s.replace(/[#*_`>]+/g, '').replace(/\s+/g, ' ').trim();
/** Last thing said in the conversation, one line (the row's preview when no search snippet applies). */
function lastLine(t: Thread | undefined): string {
  const m = t?.messages.findLast((x) => x.variant !== 'note' && x.text.trim());
  return m ? plain(m.text).slice(0, PREVIEW_CHARS) : '';
}

export function ChatHistory({ threads, projects, projectsLoading = false, onOpenFirst, onPatch, onDelete }: Props) {
  const [query, setQuery] = useState('');
  const [project, setProject] = useState(ALL);
  const [editing, setEditing] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  // Re-render every minute so "Today" / relative times stay right on a page left open.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(id); }, []);
  // "/" focuses the search (when not typing elsewhere).
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.key === '/' && !e.metaKey && !e.ctrlKey && !(el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)))) { e.preventDefault(); searchRef.current?.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const byId = useMemo(() => new Map(threads.map((t) => [t.id, t])), [threads]);
  const items = useMemo(() => filterHistory(threads, query, project === ALL ? undefined : project), [threads, query, project]);
  const groups = useMemo(() => groupHistory(items, now), [items, now]);
  const projectName = (id?: string) => (id ? projects.find((p) => p.projectId === id)?.name : undefined);
  // Filter chips: only projects that have conversations, with their counts (plus the current one, so it never vanishes).
  const chips = useMemo(() => {
    const count = new Map<string, number>();
    for (const t of threads) if (t.projectId) count.set(t.projectId, (count.get(t.projectId) ?? 0) + 1);
    if (project !== ALL && project && !count.has(project)) count.set(project, 0);
    return [...count.entries()].map(([id, n]) => ({ id, n, name: projectName(id) ?? (projectsLoading ? '…' : 'Unknown project') })).sort((a, b) => a.name.localeCompare(b.name));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threads, projects, projectsLoading, project]);
  const outside = threads.filter((t) => !t.projectId).length;
  const filtered = query.trim() !== '' || project !== ALL;
  const clear = () => { setQuery(''); setProject(ALL); searchRef.current?.focus(); };

  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') { setQuery(''); return; }
    if (e.key === 'Enter' && items[0]) onOpenFirst(items[0].id);
  };

  return (
    <div className="mx-auto w-full max-w-3xl">
      <header className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="text-title-lg font-semibold tracking-tight">Chats</h1>
          <p className="mt-1 text-body text-zinc-500 dark:text-zinc-400">
            {threads.length} conversation{threads.length === 1 ? '' : 's'} with the AI Workspace, kept in this browser for your account.
          </p>
        </div>
        <Link href="/workspace?new=1" className="btn no-underline hover:no-underline"><MessageSquarePlus className="size-4" aria-hidden />New chat</Link>
      </header>

      {threads.length === 0 ? (
        <div className="panel flex flex-col items-center px-6 py-14 text-center">
          <span className="icon-tile"><MessageSquare className="size-5" aria-hidden /></span>
          <p className="mt-4 text-body font-medium">No conversations yet</p>
          <p className="mt-1 max-w-sm text-label text-zinc-500 dark:text-zinc-400">Ask the assistant about delivery status, create requirements or steer running tasks. Your conversations show up here.</p>
          <Link href="/workspace?new=1" className="btn mt-5 no-underline hover:no-underline">Start a conversation</Link>
        </div>
      ) : (
        <>
          <label className="relative block">
            <span className="sr-only">Search conversations</span>
            <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-zinc-400" aria-hidden />
            <input ref={searchRef} type="text" role="searchbox" enterKeyHint="search" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={onSearchKey}
              placeholder="Search your chats…" className="!h-11 w-full !rounded-xl !pr-10 !pl-10 text-body" />
            {query ? (
              <button type="button" onClick={() => { setQuery(''); searchRef.current?.focus(); }} aria-label="Clear search"
                className="absolute top-1/2 right-2.5 grid size-6 -translate-y-1/2 place-items-center rounded-md text-zinc-400 hover:bg-hover hover:text-ink dark:hover:bg-hover-dark dark:hover:text-zinc-50">
                <X className="size-3.5" aria-hidden />
              </button>
            ) : <kbd className="pointer-events-none absolute top-1/2 right-3 hidden -translate-y-1/2 rounded border border-line px-1.5 font-mono text-caption text-zinc-400 sm:block dark:border-line-dark">/</kbd>}
          </label>

          {chips.length > 0 ? (
            <div role="group" aria-label="Filter by project" className="mt-3 flex w-fit max-w-full flex-wrap gap-0.5 rounded-lg bg-zinc-100 p-[3px] dark:bg-white/[0.06]">
              <Chip on={project === ALL} onClick={() => setProject(ALL)} label="All" n={threads.length} />
              {outside > 0 ? <Chip on={project === ''} onClick={() => setProject('')} label="No project" n={outside} /> : null}
              {chips.map((c) => <Chip key={c.id} on={project === c.id} onClick={() => setProject(c.id)} label={c.name} n={c.n} />)}
            </div>
          ) : null}

          {filtered ? (
            <p className="mt-4 text-label text-zinc-500 dark:text-zinc-400" aria-live="polite">
              {items.length} result{items.length === 1 ? '' : 's'}{query.trim() ? <> for “{query.trim()}”</> : null}
              <button type="button" onClick={clear} className="ml-2 font-medium text-zinc-700 underline-offset-2 hover:underline dark:text-zinc-300">Clear</button>
            </p>
          ) : null}

          <nav aria-label="Conversations" className="mt-5 space-y-6">
            {groups.length === 0 ? (
              <p className="panel px-6 py-10 text-center text-label text-zinc-500 dark:text-zinc-400">No conversation matches. Try other words or another project.</p>
            ) : groups.map((g) => (
              <section key={g.bucket} aria-label={g.label}>
                <h2 className="mb-2 px-1 text-caption font-medium text-zinc-500 dark:text-zinc-400">{g.label}</h2>
                <ul className="panel divide-y divide-line overflow-hidden dark:divide-line-dark">
                  {g.items.map((it) => editing === it.id ? (
                    <li key={it.id} className="px-2 py-2">
                      <RenameField initial={it.title} onDone={(v) => { const c = v === null ? null : cleanTitle(v); if (c && c !== it.title) onPatch(it.id, { title: c }); setEditing(null); }} />
                    </li>
                  ) : (
                    <ChatRow key={it.id} it={it} preview={it.snippet ? plain(it.snippet) : lastLine(byId.get(it.id))} snippet={!!it.snippet}
                      project={project === ALL ? projectName(it.projectId) : undefined} projects={projects}
                      onRename={() => setEditing(it.id)} onPatch={(p) => onPatch(it.id, p)} onDelete={() => onDelete(it.id)} />
                  ))}
                </ul>
              </section>
            ))}
          </nav>
          <p className="mt-6 text-center text-caption text-zinc-400 dark:text-zinc-500">The latest 50 conversations are kept in this browser. Press Enter in the search to open the first result.</p>
        </>
      )}
    </div>
  );
}

function Chip({ on, onClick, label, n }: { on: boolean; onClick: () => void; label: string; n: number }) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick} className="pill max-w-56">
      <span className="truncate">{label}</span><span className="tabular-nums text-zinc-400 dark:text-zinc-500">{n}</span>
    </button>
  );
}

function ChatRow({ it, preview, snippet, project, projects, onRename, onPatch, onDelete }: {
  it: HistoryItem; preview: string; snippet: boolean; project: string | undefined; projects: { projectId: string; name: string }[];
  onRename: () => void; onPatch: (p: ThreadPatch) => void; onDelete: () => void;
}) {
  const at = new Date(it.updatedAt || 0).toISOString();
  return (
    <li className="group relative">
      <Link href={openHref(it.id)} title={it.title}
        className="flex items-start gap-3 py-3 pr-12 pl-4 text-ink no-underline transition-colors hover:bg-hover hover:no-underline focus-visible:bg-hover dark:text-zinc-100 dark:hover:bg-hover-dark dark:focus-visible:bg-hover-dark">
        {it.streaming ? <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin text-brand-600 dark:text-brand-400" aria-label="Answer running" />
          : <MessageSquare className="mt-0.5 size-4 shrink-0 text-zinc-400" strokeWidth={1.75} aria-hidden />}
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-3">
            <span className="min-w-0 flex-1 truncate text-body font-medium">{it.title}</span>
            <time dateTime={at} title={formatDateTime(at)} className="shrink-0 text-caption text-zinc-500 tabular-nums dark:text-zinc-400">{formatRelative(at)}</time>
          </span>
          {preview ? <span className={`mt-0.5 line-clamp-1 text-label ${snippet ? 'text-zinc-700 dark:text-zinc-300' : 'text-zinc-500 dark:text-zinc-400'}`}>{preview}</span> : null}
          {project ? <span className="mt-1.5 inline-flex h-5 max-w-full items-center rounded-md bg-zinc-100 px-1.5 text-caption text-zinc-600 dark:bg-white/[0.06] dark:text-zinc-300"><span className="truncate">{project}</span></span> : null}
        </span>
      </Link>
      <RowMenu label={`Options for ${it.title}`}>
        {(close) => <ThreadMenu t={{ id: it.id, title: it.title, updatedAt: it.updatedAt, streaming: it.streaming, projectId: it.projectId }} projects={projects} canMove close={close}
          onRename={onRename} onPatch={onPatch} onDelete={onDelete} />}
      </RowMenu>
    </li>
  );
}
