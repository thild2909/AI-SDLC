'use client';
/**
 * App shell, Claude-style: a light paper sidebar (brand · New task · primary links · collapsible Engineering / AI
 * Operations groups · Recents = workspace conversations · account footer), collapsible to icons on desktop and a
 * slide-in drawer below md. The AI Workspace renders full-bleed; every other page gets the padded content column.
 */
import { ChevronRight, Folder, FolderOpen, Loader2, Menu, PanelLeftClose, PanelLeftOpen, SquarePen, Trash2, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { NAV_ICONS } from '@/components/icons';
import { useRecentThreads, type RecentThread } from '@/components/workspace/store';
import { NAV, activeLink, type NavGroup } from '@/lib/nav';
import { canAccessRoute, visibleNav } from '@/lib/permissions';
import { trpc } from '@/lib/trpc/react';
import { UserMenu } from '@/components/user-menu';

interface ShellProps { owner: string; subject: string | null; mode: string | null; roles: string[]; children: ReactNode }

const COLLAPSE_KEY = 'msn.sidebar.collapsed';
const GROUPS_KEY = 'msn.sidebar.groups';
export const NEW_TASK_EVENT = 'msn:new-task';

export function AppShell({ owner, subject, mode, roles, children }: ShellProps) {
  const path = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setCollapsed(localStorage.getItem(COLLAPSE_KEY) === '1');
    try { setOpenGroups(JSON.parse(localStorage.getItem(GROUPS_KEY) ?? '{}') as Record<string, boolean>); } catch { /* ignore */ }
  }, []);
  useEffect(() => { setMobileOpen(false); }, [path]);
  useEffect(() => {
    if (!mobileOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMobileOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mobileOpen]);
  const toggle = () => setCollapsed((c) => { localStorage.setItem(COLLAPSE_KEY, c ? '0' : '1'); return !c; });
  const toggleGroup = (id: string, now: boolean) => setOpenGroups((g) => {
    const next = { ...g, [id]: !now };
    try { localStorage.setItem(GROUPS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    return next;
  });
  const fullBleed = path === '/workspace' || path.startsWith('/workspace/') || /^\/work\/[^/]+\/graph$/.test(path) || /^\/reviews\/projects\/[^/]+$/.test(path);
  // RBAC: pages the user's roles cannot open (Administration, Audit, …) are not offered (lib/permissions).
  const groups = visibleNav(NAV, { roles }).filter((g) => g.placement !== 'account');
  const inboxAllowed = !!subject && canAccessRoute({ roles }, '/inbox');
  const inbox = trpc.inbox.list.useQuery({ status: 'open', limit: 50 }, { enabled: inboxAllowed, refetchInterval: 60_000, staleTime: 30_000, retry: false });
  const inboxCount = inbox.data?.items.length ?? 0;
  // Auth screens stand alone (no navigation), centred.
  if (path === '/login' || path.startsWith('/login/')) {
    return <main id="main" className="flex min-h-dvh flex-col items-center justify-center px-4 py-12">{children}</main>;
  }
  const iconOnly = collapsed ? 'md:sr-only' : '';
  // Already on "/": a same-URL Link is a no-op, so ask the home prompt to reset instead (components/home-prompt.tsx).
  const newTask = (e: MouseEvent) => {
    if (path !== '/') return;
    e.preventDefault();
    setMobileOpen(false);
    window.dispatchEvent(new Event(NEW_TASK_EVENT));
  };

  return (
    <div className="flex h-dvh overflow-hidden">
      {/* mobile top bar */}
      <div className="fixed inset-x-0 top-0 z-30 flex h-12 items-center justify-between border-b border-line bg-sidebar px-3 md:hidden dark:border-line-dark dark:bg-sidebar-dark">
        <button type="button" className="btn-ghost !p-1.5" aria-expanded={mobileOpen} aria-controls="sidebar" onClick={() => setMobileOpen((v) => !v)}>
          {mobileOpen ? <X className="size-5" aria-hidden /> : <Menu className="size-5" aria-hidden />}<span className="sr-only">Menu</span>
        </button>
        <Brand />
        <Link href="/" onClick={newTask} className="btn-ghost !p-1.5" aria-label="New task"><SquarePen className="size-5" aria-hidden /></Link>
      </div>
      {mobileOpen ? <div className="fixed inset-0 z-30 bg-zinc-950/40 backdrop-blur-[2px] md:hidden" aria-hidden onClick={() => setMobileOpen(false)} /> : null}

      <nav
        id="sidebar" aria-label="Main"
        className={`fixed inset-y-0 left-0 z-40 flex w-[272px] max-w-[85vw] flex-col border-r border-line bg-sidebar transition-[width,transform] duration-200 dark:border-line-dark dark:bg-sidebar-dark md:static md:max-w-none md:translate-x-0 ${mobileOpen ? 'translate-x-0 shadow-2xl' : '-translate-x-full'} ${collapsed ? 'md:w-[60px]' : 'md:w-[260px]'}`}
      >
        <div className={`flex h-14 shrink-0 items-center gap-2 px-3 ${collapsed ? 'md:justify-center md:px-0' : 'justify-between'}`}>
          <span className={collapsed ? 'md:hidden' : ''}><Brand /></span>
          <button type="button" className="hidden rounded-lg p-1.5 text-zinc-500 transition-colors hover:bg-hover hover:text-ink md:inline-flex dark:text-zinc-400 dark:hover:bg-hover-dark dark:hover:text-zinc-50" onClick={toggle} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
            {collapsed ? <PanelLeftOpen className="size-[18px]" aria-hidden /> : <PanelLeftClose className="size-[18px]" aria-hidden />}
          </button>
        </div>

        <div className={`px-2 pb-1 ${collapsed ? 'md:px-2.5' : ''}`}>
          <Link href="/" onClick={newTask} title="New task" className={`side-link font-medium !text-ink dark:!text-zinc-50 ${collapsed ? 'md:justify-center md:px-0' : ''}`}>
            <span className="grid size-[22px] shrink-0 place-items-center rounded-full bg-brand-600 text-white dark:bg-brand-500"><SquarePen className="size-3" strokeWidth={2.25} aria-hidden /></span>
            <span className={iconOnly}>New task</span>
          </Link>
        </div>

        <div className="scroll-thin flex flex-1 flex-col overflow-y-auto px-2 pb-3">
          {groups.map((g) => {
            const holdsCurrent = activeLink(path, g.links) !== null;
            const open = !g.label || collapsed || (openGroups[g.id] ?? holdsCurrent);
            return (
              <div key={g.id} className={g.label ? 'mt-1' : ''}>
                {g.label ? (
                  collapsed ? <hr className="mx-2 my-2 hidden border-line md:block dark:border-line-dark" aria-hidden /> : null
                ) : null}
                {g.label ? (
                  <button type="button" onClick={() => toggleGroup(g.id, open)} aria-expanded={open}
                    className={`side-link w-full !text-zinc-500 dark:!text-zinc-400 ${collapsed ? 'md:hidden' : ''}`}>
                    <ChevronRight className={`size-3.5 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden />
                    <span className="flex-1 text-left text-[12.5px] font-medium">{g.label}</span>
                    {!open && holdsCurrent ? <span className="size-1.5 rounded-full bg-brand-500" aria-label="contains current page" /> : null}
                  </button>
                ) : null}
                {open ? <GroupLinks group={g} path={path} collapsed={collapsed} indent={!!g.label} inboxCount={inboxCount} /> : null}
              </div>
            );
          })}

          {subject && !collapsed ? <Suspense><Recents owner={owner} path={path} /></Suspense> : null}
        </div>

        <UserMenu subject={subject} mode={mode} roles={roles} collapsed={collapsed} />
      </nav>

      <main id="main" className="relative min-w-0 flex-1 overflow-y-auto bg-page pt-12 md:pt-0 dark:bg-page-dark">
        {fullBleed ? children : <div className="mx-auto w-full max-w-[1280px] px-4 py-6 sm:px-6 md:px-10 md:py-10">{children}</div>}
      </main>
    </div>
  );
}

function GroupLinks({ group, path, collapsed, indent, inboxCount }: { group: NavGroup; path: string; collapsed: boolean; indent: boolean; inboxCount: number }) {
  return (
    <ul className="space-y-px">
      {group.links.map((l) => {
        const Icon = NAV_ICONS[l.icon];
        const on = activeLink(path, group.links) === l.href; // most specific link wins (/context-models vs /context-models/prompt-logs; /reviews → "5. Development")
        const badge = l.href === '/inbox' && inboxCount > 0 ? (inboxCount >= 50 ? '50+' : String(inboxCount)) : null;
        return (
          <li key={l.href}>
            <Link href={l.href} aria-current={on ? 'page' : undefined} title={l.label}
              className={`side-link ${indent && !collapsed ? 'pl-3' : ''} ${collapsed ? 'md:justify-center md:px-0' : ''}`}>
              <Icon className={`size-[17px] shrink-0 ${on ? 'text-brand-600 dark:text-brand-400' : 'text-zinc-500 dark:text-zinc-400'}`} strokeWidth={1.75} aria-hidden />
              <span className={`flex-1 truncate ${collapsed ? 'md:sr-only' : ''}`}>{l.label}</span>
              {badge ? (
                <span className={`rounded-full bg-brand-600 px-1.5 text-[11px] leading-[18px] font-semibold tabular-nums text-white dark:bg-brand-500 ${collapsed ? 'md:absolute md:top-0.5 md:right-0.5 md:px-1 md:text-[9.5px] md:leading-[14px]' : ''}`}>
                  {badge}<span className="sr-only"> open</span>
                </span>
              ) : null}
              {l.status === 'preview' ? <span className={`rounded-md px-1.5 py-px text-[10.5px] font-medium text-zinc-500 ring-1 ring-line ring-inset dark:ring-line-dark ${collapsed ? 'md:hidden' : ''}`}>Soon</span> : null}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

const PROJECT_FOLDERS_KEY = 'msn.sidebar.projectFolders';

/**
 * Workspace conversations, most recent first (stored in this browser, components/workspace/store.ts), Claude-style:
 * a conversation scoped to a project lives in that project's folder; the rest are listed under Recents.
 */
function Recents({ owner, path }: { owner: string; path: string }) {
  const router = useRouter();
  const params = useSearchParams();
  const { items, remove } = useRecentThreads(owner);
  const projects = trpc.projects.list.useQuery(undefined, { staleTime: 60_000, retry: false });
  const [folders, setFolders] = useState<Record<string, boolean>>({});
  useEffect(() => { try { setFolders(JSON.parse(localStorage.getItem(PROJECT_FOLDERS_KEY) ?? '{}') as Record<string, boolean>); } catch { /* ignore */ } }, []);
  const current = path === '/workspace' ? params.get('t') : null;
  const names = new Map((projects.data?.items ?? []).map((p) => [p.projectId, p.name] as const));
  // Folders in order of their latest conversation; a project this user cannot see (deleted, no access) falls back to Recents.
  const byProject = new Map<string, RecentThread[]>();
  const loose: RecentThread[] = [];
  for (const t of items) {
    if (t.projectId && names.has(t.projectId)) byProject.set(t.projectId, [...(byProject.get(t.projectId) ?? []), t]);
    else loose.push(t);
  }
  const onDelete = (t: RecentThread) => { remove(t.id); if (t.id === current) router.replace('/workspace'); };
  const toggleFolder = (id: string, now: boolean) => setFolders((f) => {
    const next = { ...f, [id]: !now };
    try { localStorage.setItem(PROJECT_FOLDERS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    return next;
  });
  return (
    <>
      {byProject.size ? (
        <section aria-labelledby="h-projects" className="mt-2">
          <p id="h-projects" className="side-label">Projects</p>
          <ul className="space-y-px">
            {[...byProject].map(([pid, threads]) => {
              const holdsCurrent = threads.some((t) => t.id === current);
              const open = folders[pid] ?? true;
              const running = threads.some((t) => t.streaming);
              return (
                <li key={pid} className="relative">
                  {/* Claude-style: the name opens the project (its chats + a composer to start one there); the icon folds the folder. */}
                  <Link href={`/projects/${encodeURIComponent(pid)}`} title={names.get(pid)}
                    aria-current={path === `/projects/${encodeURIComponent(pid)}` ? 'page' : undefined} className="side-link pl-9">
                    <span className="flex-1 truncate">{names.get(pid)}</span>
                    {!open && (holdsCurrent || running) ? <span className="size-1.5 rounded-full bg-brand-500" aria-label={running ? 'running' : 'contains current conversation'} /> : null}
                  </Link>
                  <button type="button" onClick={() => toggleFolder(pid, open)} aria-expanded={open}
                    aria-label={`${open ? 'Collapse' : 'Expand'} ${names.get(pid) ?? 'project'}`}
                    className="absolute top-1 left-1.5 rounded-md p-1 text-zinc-500 hover:bg-canvas hover:text-ink dark:text-zinc-400 dark:hover:bg-canvas-dark dark:hover:text-zinc-50">
                    {open ? <FolderOpen className="size-[17px]" strokeWidth={1.75} aria-hidden /> : <Folder className="size-[17px]" strokeWidth={1.75} aria-hidden />}
                  </button>
                  {open ? (
                    <ul className="ml-[18px] space-y-px border-l border-line pl-1.5 dark:border-line-dark">
                      {threads.map((t) => <ThreadLink key={t.id} t={t} current={current} onDelete={onDelete} />)}
                    </ul>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      <section aria-labelledby="h-recents" className="mt-2">
        <p id="h-recents" className="side-label">Recents</p>
        {items.length === 0 ? (
          <p className="px-2.5 py-1 text-[12.5px] text-zinc-500 dark:text-zinc-400">Your conversations with the agents show up here.</p>
        ) : loose.length === 0 ? (
          <p className="px-2.5 py-1 text-[12.5px] text-zinc-500 dark:text-zinc-400">Conversations without a project show up here.</p>
        ) : (
          <ul className="space-y-px">
            {loose.map((t) => <ThreadLink key={t.id} t={t} current={current} onDelete={onDelete} />)}
          </ul>
        )}
      </section>
    </>
  );
}

function ThreadLink({ t, current, onDelete }: { t: RecentThread; current: string | null; onDelete: (t: RecentThread) => void }) {
  return (
    <li className="group relative">
      <Link href={`/workspace?t=${encodeURIComponent(t.id)}`} aria-current={t.id === current ? 'page' : undefined} title={t.title}
        className="side-link pr-8">
        {t.streaming ? <Loader2 className="size-3.5 shrink-0 animate-spin text-brand-600" aria-label="running" /> : null}
        <span className="truncate">{t.title}</span>
      </Link>
      <button type="button" aria-label={`Delete conversation ${t.title}`} onClick={() => onDelete(t)}
        className="absolute top-1 right-1 rounded-md p-1 text-zinc-400 opacity-0 transition-opacity hover:bg-canvas hover:text-red-600 focus-visible:opacity-100 group-hover:opacity-100 dark:hover:bg-canvas-dark">
        <Trash2 className="size-3.5" aria-hidden />
      </button>
    </li>
  );
}

/** Product mark: a clay four-point "nova", then the product name in the serif display face. */
function Brand() {
  return (
    <Link href="/" className="flex items-center gap-2 text-ink no-underline hover:no-underline dark:text-zinc-50">
      <svg viewBox="0 0 24 24" className="size-[22px] text-brand-500" fill="currentColor" aria-hidden><path d="M12 2c.5 4.6 2.4 7.5 10 10-7.6 2.5-9.5 5.4-10 10-.5-4.6-2.4-7.5-10-10 7.6-2.5 9.5-5.4 10-10Z" /></svg>
      <span className="font-display text-[17px] tracking-[-0.01em]">MSN AI SDLC</span>
    </Link>
  );
}
