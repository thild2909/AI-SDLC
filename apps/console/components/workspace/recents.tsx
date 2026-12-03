'use client';
/**
 * Conversation list of the AI Workspace page (left column of components/workspace/workspace.tsx, Claude-style):
 * the latest conversations, titles only, newest first, each with a "⋯" menu (Rename, Move to project, Delete), and
 * "All chats" (/chats) for the full searchable history. Data: the browser's workspace store (store.ts), per tenant + user.
 */
import { Check, ChevronLeft, FolderClosed, Loader2, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cleanTitle } from '@/lib/chat-history';
import { useRecentThreads, type RecentThread, type ThreadPatch } from './store';

/** Conversations listed in the workspace column; the rest are on /chats. */
export const RECENTS_LIMIT = 50;

export const ROW = 'group relative flex min-h-8 items-center gap-2 rounded-lg px-2.5 py-1.5 text-body text-zinc-800 no-underline transition-colors hover:bg-rail-accent hover:text-ink hover:no-underline focus-visible:outline-2 focus-visible:outline-ring aria-[current=page]:bg-rail-accent aria-[current=page]:text-ink dark:text-zinc-200 dark:hover:bg-rail-accent-dark dark:hover:text-zinc-50 dark:aria-[current=page]:bg-rail-accent-dark dark:aria-[current=page]:text-zinc-50';

/** `activeId`: the conversation open in the workspace. `onNavigate`: a row was followed (closes the mobile drawer). */
export function RecentChats({ owner, activeId, projects, canMove, onNavigate }: {
  owner: string; activeId: string | null; projects: { projectId: string; name: string }[]; canMove: boolean; onNavigate?: () => void;
}) {
  const { items, remove, patch } = useRecentThreads(owner);
  const [editing, setEditing] = useState<string | null>(null);
  const recents = items.slice(0, RECENTS_LIMIT);
  if (recents.length === 0) return <p className="px-2.5 py-1 text-caption text-zinc-500 dark:text-zinc-400">No conversations yet.</p>;
  return (
    <ul className="space-y-px">
      {recents.map((t) => editing === t.id ? (
        <li key={t.id}><RenameField initial={t.title} onDone={(v) => { const c = v === null ? null : cleanTitle(v); if (c && c !== t.title) patch(t.id, { title: c }); setEditing(null); }} /></li>
      ) : (
        <RecentRow key={t.id} t={t} on={t.id === activeId} projects={projects} canMove={canMove} onNavigate={onNavigate}
          onRename={() => setEditing(t.id)} onPatch={(c) => patch(t.id, c)} onDelete={() => remove(t.id)} />
      ))}
      <li><Link href="/chats" onClick={onNavigate} className={`${ROW} text-zinc-500 dark:text-zinc-400`}>All chats<span className="ml-auto text-caption tabular-nums">{items.length}</span></Link></li>
    </ul>
  );
}

function RecentRow({ t, on, projects, canMove, onNavigate, onRename, onPatch, onDelete }: {
  t: RecentThread; on: boolean; projects: { projectId: string; name: string }[]; canMove: boolean; onNavigate?: (() => void) | undefined;
  onRename: () => void; onPatch: (c: ThreadPatch) => void; onDelete: () => void;
}) {
  return (
    <li className="group relative">
      <Link href={`/workspace?t=${encodeURIComponent(t.id)}`} onClick={onNavigate} aria-current={on ? 'page' : undefined} className={`${ROW} pr-9`} title={t.title}>
        <span className="flex-1 truncate">{t.title}</span>
        {t.streaming ? <Loader2 className="size-3.5 shrink-0 animate-spin text-brand-600 group-hover:invisible" aria-label="Answer running" /> : null}
      </Link>
      <RowMenu label={`Options for ${t.title}`}>
        {(close) => <ThreadMenu t={t} projects={projects} canMove={canMove} close={close} onRename={onRename} onPatch={onPatch} onDelete={onDelete} />}
      </RowMenu>
    </li>
  );
}

export function ThreadMenu({ t, projects, canMove, close, onRename, onPatch, onDelete }: {
  t: RecentThread; projects: { projectId: string; name: string }[]; canMove: boolean; close: () => void;
  onRename: () => void; onPatch: (c: ThreadPatch) => void; onDelete: () => void;
}) {
  const [view, setView] = useState<'main' | 'move' | 'delete'>('main');
  if (view === 'delete') {
    return (
      <div className="w-56 p-2 text-caption">
        <p className="mb-1 font-medium text-ink dark:text-zinc-50">Delete this chat?</p>
        <p className="mb-2 text-zinc-500 dark:text-zinc-400">{t.streaming ? 'Its running answer is stopped. ' : ''}This cannot be undone.</p>
        <div className="flex gap-1.5">
          <button type="button" autoFocus className="rounded-md bg-red-600 px-2 py-1 font-medium text-white hover:bg-red-700" onClick={() => { close(); onDelete(); }}>Delete</button>
          <button type="button" className="rounded-md px-2 py-1 hover:bg-hover dark:hover:bg-hover-dark" onClick={() => setView('main')}>Cancel</button>
        </div>
      </div>
    );
  }
  if (view === 'move') {
    return (
      <div className="w-56">
        <MenuItem icon={<ChevronLeft className="size-3.5" aria-hidden />} onClick={() => setView('main')}>Move to project</MenuItem>
        <hr className="my-1 border-line dark:border-line-dark" />
        <div className="max-h-64 overflow-y-auto">
          <MenuItem icon={!t.projectId ? <Check className="size-3.5" aria-hidden /> : <span className="size-3.5" />} onClick={() => { onPatch({ projectId: undefined }); close(); }}>No project</MenuItem>
          {projects.map((p) => (
            <MenuItem key={p.projectId} icon={t.projectId === p.projectId ? <Check className="size-3.5" aria-hidden /> : <FolderClosed className="size-3.5" aria-hidden />}
              onClick={() => { onPatch({ projectId: p.projectId }); close(); }}>{p.name}</MenuItem>
          ))}
          {projects.length === 0 ? <p className="px-2.5 py-1.5 text-caption text-zinc-500">No projects.</p> : null}
        </div>
      </div>
    );
  }
  return (
    <div className="w-48">
      <MenuItem icon={<Pencil className="size-3.5" aria-hidden />} onClick={() => { close(); onRename(); }}>Rename</MenuItem>
      {canMove ? <MenuItem icon={<FolderClosed className="size-3.5" aria-hidden />} onClick={() => setView('move')}>Move to project</MenuItem> : null}
      <hr className="my-1 border-line dark:border-line-dark" />
      <MenuItem danger icon={<Trash2 className="size-3.5" aria-hidden />} onClick={() => setView('delete')}>Delete</MenuItem>
    </div>
  );
}

export function MenuItem({ icon, children, onClick, danger }: { icon: React.ReactNode; children: React.ReactNode; onClick: () => void; danger?: boolean }) {
  return (
    <button type="button" role="menuitem" onClick={onClick}
      className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-body transition-colors hover:bg-hover dark:hover:bg-hover-dark ${danger ? 'text-red-600 dark:text-red-400' : 'text-zinc-800 dark:text-zinc-200'}`}>
      {icon}<span className="min-w-0 flex-1 truncate">{children}</span>
    </button>
  );
}

/**
 * "⋯" button shown on row hover / focus, opening a menu. The menu is portalled to <body> and `position: fixed` at the
 * button, so no scroll container or CSS transform clips or offsets it; it closes on outside click, Escape, scroll or resize.
 */
export function RowMenu({ label, children }: { label: string; children: (close: () => void) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const close = () => { setOpen(false); btn.current?.focus(); };
  useLayoutEffect(() => {
    if (!open || !btn.current) return;
    const r = btn.current.getBoundingClientRect();
    const h = menu.current?.offsetHeight ?? 160;
    const w = menu.current?.offsetWidth ?? 200;
    setPos({ top: Math.max(8, Math.min(r.bottom + 4, window.innerHeight - h - 8)), left: Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    const onMove = (e: Event) => { if (!menu.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); window.removeEventListener('scroll', onMove, true); window.removeEventListener('resize', onMove); };
  }, [open]);
  return (
    <>
      <button ref={btn} type="button" aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}
        className={`absolute top-1/2 right-1 grid size-7 -translate-y-1/2 place-items-center rounded-md text-zinc-500 hover:bg-black/5 hover:text-ink dark:text-zinc-400 dark:hover:bg-white/10 dark:hover:text-zinc-50 ${open ? 'visible' : 'invisible group-focus-within:visible group-hover:visible'}`}>
        <MoreHorizontal className="size-4" aria-hidden />
      </button>
      {open ? createPortal(
        <div ref={menu} role="menu" aria-label={label} style={pos ? { top: pos.top, left: pos.left } : { visibility: 'hidden' }}
          className="fixed z-50 rounded-lg border border-line bg-canvas p-1 shadow-float dark:border-line-dark dark:bg-canvas-dark">
          {children(close)}
        </div>, document.body,
      ) : null}
    </>
  );
}

export function RenameField({ initial, onDone }: { initial: string; onDone: (v: string | null) => void }) {
  const [v, setV] = useState(initial);
  const done = useRef(false);
  const finish = (x: string | null) => { if (done.current) return; done.current = true; onDone(x); };
  return (
    <form onSubmit={(e) => { e.preventDefault(); finish(v); }} className="px-1 py-0.5">
      <input autoFocus value={v} maxLength={120} aria-label="Chat name" onChange={(e) => setV(e.target.value)} onBlur={() => finish(v)}
        onFocus={(e) => e.currentTarget.select()} onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); finish(null); } }}
        className="h-8 w-full text-body" />
    </form>
  );
}
