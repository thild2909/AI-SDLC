'use client';
/**
 * App shell (issue-tracker layout):
 *  - an icon rail (56px) on the quiet app background: brand tile, New task, Inbox (open count), the spaces
 *    (Home · Work · SDLC · AI Ops), Settings and the account avatar at the foot;
 *  - a rounded content card next to it holding the space panel (the current space's links; Home also lists the
 *    workspace conversations) and the page: a 48px header bar (panel toggle + breadcrumb) over the scrolling body.
 * Below md the rail + panel become a slide-in drawer under a 48px top bar.
 */
import { Bot, ChevronRight, Folder, FolderOpen, GitBranch, Home, Inbox, ListTodo, Loader2, Menu, PanelLeft, Settings, SquarePen, Trash2, X, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { NAV_ICONS } from '@/components/icons';
import { useRecentThreads, type RecentThread } from '@/components/workspace/store';
import { NAV, activeLink, type NavLink } from '@/lib/nav';
import { canAccessRoute, visibleNav } from '@/lib/permissions';
import { trpc } from '@/lib/trpc/react';
import { UserMenu } from '@/components/user-menu';

interface ShellProps { owner: string; subject: string | null; mode: string | null; roles: string[]; children: ReactNode }

const PANEL_KEY = 'msn.sidebar.collapsed';
export const NEW_TASK_EVENT = 'msn:new-task';

type SpaceId = 'home' | 'work' | 'eng' | 'ops' | 'settings';
interface Space { id: SpaceId; label: string; title: string; Icon: LucideIcon; links: NavLink[] }

/** Account / configuration pages: the Settings space (gear at the foot of the rail). */
const SETTINGS_LINKS: NavLink[] = [
  { href: '/profile', label: 'Profile', icon: 'settings' },
  { href: '/account', label: 'Account & security', icon: 'policies' },
  { href: '/settings/assistant', label: 'Personalization', icon: 'workspace' },
  { href: '/settings', label: 'Settings', icon: 'settings' },
  { href: '/admin', label: 'Administration', icon: 'admin' },
];
/** Routes that belong to a space without being one of its links. */
const SPACE_OF_PREFIX: [string, SpaceId][] = [['/tasks', 'work'], ['/traceability', 'work'], ['/knowledge', 'ops'], ['/ai-ops', 'ops']];

/** The spaces of the rail, built from the RBAC-filtered NAV (lib/nav.ts) so nothing the user cannot open is offered. */
function buildSpaces(roles: string[]): Space[] {
  const groups = visibleNav(NAV, { roles });
  const links = (id: string) => groups.find((g) => g.id === id)?.links ?? [];
  const main = links('main');
  const spaces: Space[] = [
    { id: 'home', label: 'Home', title: 'Home', Icon: Home, links: main.filter((l) => ['/', '/workspace', '/inbox'].includes(l.href)) },
    { id: 'work', label: 'Work', title: 'Work', Icon: ListTodo, links: main.filter((l) => ['/projects', '/work'].includes(l.href)) },
    { id: 'eng', label: 'SDLC', title: 'Engineering', Icon: GitBranch, links: links('eng') },
    { id: 'ops', label: 'AI Ops', title: 'AI Operations', Icon: Bot, links: links('ops') },
    { id: 'settings', label: 'Settings', title: 'Settings', Icon: Settings, links: SETTINGS_LINKS.filter((l) => canAccessRoute({ roles }, l.href)) },
  ];
  return spaces.filter((s) => s.links.length > 0 || s.id === 'home');
}

function spaceOf(path: string, spaces: Space[]): Space {
  const hit = spaces.find((s) => activeLink(path, s.links) !== null);
  if (hit) return hit;
  const pre = SPACE_OF_PREFIX.find(([p]) => path === p || path.startsWith(`${p}/`));
  return spaces.find((s) => s.id === pre?.[1]) ?? spaces[0]!;
}

export function AppShell({ owner, subject, mode, roles, children }: ShellProps) {
  const path = usePathname();
  const [panelHidden, setPanelHidden] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  useEffect(() => { setPanelHidden(localStorage.getItem(PANEL_KEY) === '1'); }, []);
  useEffect(() => { setMobileOpen(false); }, [path]);
  useEffect(() => {
    if (!mobileOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMobileOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mobileOpen]);
  const togglePanel = () => setPanelHidden((c) => { localStorage.setItem(PANEL_KEY, c ? '0' : '1'); return !c; });

  const inboxAllowed = !!subject && canAccessRoute({ roles }, '/inbox');
  const inbox = trpc.inbox.list.useQuery({ status: 'open', limit: 50 }, { enabled: inboxAllowed, refetchInterval: 60_000, staleTime: 30_000, retry: false });
  const inboxCount = inbox.data?.items.length ?? 0;

  // Auth screens stand alone (no navigation), centred.
  if (path === '/login' || path.startsWith('/login/')) {
    return <main id="main" className="flex min-h-dvh flex-col items-center justify-center bg-page px-4 py-12 dark:bg-page-dark">{children}</main>;
  }
  const spaces = buildSpaces(roles);
  const space = spaceOf(path, spaces);
  const fullBleed = path === '/workspace' || path.startsWith('/workspace/') || /^\/work\/[^/]+\/graph$/.test(path) || /^\/reviews\/projects\/[^/]+$/.test(path);
  // Already on "/": a same-URL Link is a no-op, so ask the home prompt to reset instead (components/home-prompt.tsx).
  const newTask = (e: MouseEvent) => {
    if (path !== '/') return;
    e.preventDefault();
    setMobileOpen(false);
    window.dispatchEvent(new Event(NEW_TASK_EVENT));
  };
  const current = activeLink(path, space.links);
  const crumb = space.links.find((l) => l.href === current)?.label;

  return (
    <div className="flex h-dvh overflow-hidden bg-page dark:bg-page-dark">
      {/* mobile top bar */}
      <div className="fixed inset-x-0 top-0 z-30 flex h-12 items-center gap-2 border-b border-line bg-content px-2 md:hidden dark:border-line-dark dark:bg-content-dark">
        <button type="button" className="btn-ghost !size-8 !p-0" aria-expanded={mobileOpen} aria-controls="sidebar" onClick={() => setMobileOpen((v) => !v)}>
          {mobileOpen ? <X className="size-[18px]" aria-hidden /> : <Menu className="size-[18px]" aria-hidden />}<span className="sr-only">Menu</span>
        </button>
        <Crumbs space={space} crumb={crumb} />
        <Link href="/" onClick={newTask} className="btn-ghost ml-auto !size-8 !p-0" aria-label="New task"><SquarePen className="size-[18px]" aria-hidden /></Link>
      </div>
      {mobileOpen ? <div className="fixed inset-0 z-30 bg-black/10 backdrop-blur-[2px] md:hidden" aria-hidden onClick={() => setMobileOpen(false)} /> : null}

      <div id="sidebar" className={`fixed inset-y-0 left-0 z-40 flex max-w-[90vw] bg-page transition-transform duration-200 md:static md:translate-x-0 dark:bg-page-dark ${mobileOpen ? 'translate-x-0 shadow-float' : '-translate-x-full'}`}>
        <Rail spaces={spaces} space={space} path={path} inboxAllowed={inboxAllowed} inboxCount={inboxCount} newTask={newTask} subject={subject} mode={mode} roles={roles} />
        {/* On mobile the panel rides in the drawer next to the rail. */}
        <div className="flex w-[260px] flex-col border-l border-line bg-content md:hidden dark:border-line-dark dark:bg-content-dark">
          <SpacePanel space={space} path={path} owner={owner} subject={subject} newTask={newTask} />
        </div>
      </div>

      <div className="flex min-w-0 flex-1 flex-col pt-12 md:pt-2 md:pr-2 md:pb-2">
        <div className="flex min-h-0 flex-1 overflow-hidden bg-content md:rounded-xl md:shadow-card md:ring-1 md:ring-line dark:bg-content-dark dark:md:ring-line-dark">
          <nav aria-label={space.title}
            className={`hidden shrink-0 flex-col overflow-hidden border-r border-line transition-[width] duration-200 ease-out md:flex dark:border-line-dark ${panelHidden ? 'md:w-0 md:border-r-0' : 'md:w-[260px]'}`}>
            <div className="flex w-[260px] min-h-0 flex-1 flex-col">
              <SpacePanel space={space} path={path} owner={owner} subject={subject} newTask={newTask} />
            </div>
          </nav>
          <main id="main" className="relative flex min-w-0 flex-1 flex-col">
            {fullBleed ? null : (
              <header className="hidden h-12 shrink-0 items-center gap-2 border-b border-line px-3 md:flex dark:border-line-dark">
                <button type="button" onClick={togglePanel} className="btn-ghost !size-7 !p-0" aria-label={panelHidden ? 'Show sidebar' : 'Hide sidebar'} title={panelHidden ? 'Show sidebar' : 'Hide sidebar'}>
                  <PanelLeft className="size-4" aria-hidden />
                </button>
                <Crumbs space={space} crumb={crumb} />
              </header>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto">
              {fullBleed ? children : <div className="mx-auto w-full max-w-[1200px] px-4 py-6 sm:px-6 md:px-8 md:py-8">{children}</div>}
            </div>
          </main>
        </div>
      </div>
    </div>
  );
}

function Crumbs({ space, crumb }: { space: Space; crumb: string | undefined }) {
  const first = space.links[0];
  return (
    <nav aria-label="Location" className="flex min-w-0 items-center gap-1.5 text-body">
      {first && crumb && crumb !== first.label ? (
        <Link href={first.href} className="shrink-0 text-zinc-500 no-underline hover:text-ink hover:no-underline dark:text-zinc-400 dark:hover:text-zinc-50">{space.title}</Link>
      ) : <span className={crumb ? 'sr-only' : 'font-medium text-ink dark:text-zinc-50'}>{space.title}</span>}
      {crumb ? (
        <>
          {first && crumb !== first.label ? <ChevronRight className="size-3 shrink-0 text-faint dark:text-faint-dark" aria-hidden /> : null}
          <span className="truncate font-medium text-ink dark:text-zinc-50">{crumb.replace(/^\d+\.\s*/, '')}</span>
        </>
      ) : null}
    </nav>
  );
}

const RAIL_BTN = 'relative grid size-9 place-items-center rounded-lg text-zinc-500 no-underline transition-colors hover:bg-rail-accent/70 hover:text-ink hover:no-underline focus-visible:outline-2 focus-visible:outline-ring dark:text-zinc-400 dark:hover:bg-rail-accent-dark/70 dark:hover:text-zinc-50';
const RAIL_ON = '!bg-rail-accent !text-ink dark:!bg-rail-accent-dark dark:!text-zinc-50';

function Rail({ spaces, space, path, inboxAllowed, inboxCount, newTask, subject, mode, roles }: {
  spaces: Space[]; space: Space; path: string; inboxAllowed: boolean; inboxCount: number; newTask: (e: MouseEvent) => void;
  subject: string | null; mode: string | null; roles: string[];
}) {
  const inboxOn = path === '/inbox' || path.startsWith('/inbox/');
  const settings = spaces.find((s) => s.id === 'settings');
  return (
    <nav aria-label="Spaces" className="flex w-14 shrink-0 flex-col items-center overflow-y-auto pt-2 pb-2.5 [scrollbar-width:none] md:pt-[15px]">
      <Link href="/" title="MSN AI SDLC" className="grid size-[34px] place-items-center rounded-lg bg-primary text-white no-underline shadow-card hover:no-underline dark:bg-zinc-100 dark:text-zinc-900">
        <BrandMark className="size-[18px]" />
        <span className="sr-only">MSN AI SDLC home</span>
      </Link>
      <div className="my-2 flex flex-col items-center gap-1">
        <Link href="/" onClick={newTask} className={RAIL_BTN} title="New task" aria-label="New task"><SquarePen className="size-[18px]" aria-hidden /></Link>
        {inboxAllowed ? (
          <Link href="/inbox" className={`${RAIL_BTN} ${inboxOn ? RAIL_ON : ''}`} title="Approvals & Inbox" aria-current={inboxOn ? 'page' : undefined}>
            <Inbox className="size-[18px]" aria-hidden /><span className="sr-only">Inbox</span>
            {inboxCount > 0 ? (
              <span className="absolute -top-0.5 -right-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-brand-600 px-1 text-[10px] leading-none font-medium tabular-nums text-white ring-2 ring-page dark:bg-brand-500 dark:ring-page-dark">
                {inboxCount >= 50 ? '50+' : inboxCount}<span className="sr-only"> open</span>
              </span>
            ) : null}
          </Link>
        ) : null}
      </div>
      <ul className="flex flex-col items-center gap-0.5">
        {spaces.filter((s) => s.id !== 'settings').map((s) => {
          const on = s.id === space.id && !inboxOn;
          const href = s.links[0]?.href ?? '/';
          return (
            <li key={s.id}>
              <Link href={href} aria-current={on ? 'true' : undefined} title={s.title}
                className={`flex size-12 flex-col items-center justify-center gap-1 rounded-xl no-underline transition-colors hover:no-underline focus-visible:outline-2 focus-visible:outline-ring ${on
                  ? 'bg-rail-accent font-medium text-ink dark:bg-rail-accent-dark dark:text-zinc-50'
                  : 'text-zinc-500 hover:bg-rail-accent/60 hover:text-ink dark:text-zinc-400 dark:hover:bg-rail-accent-dark/60 dark:hover:text-zinc-50'}`}>
                <s.Icon className="size-5" strokeWidth={on ? 2.1 : 1.8} aria-hidden />
                <span className="max-w-full truncate px-0.5 text-[11px] leading-[14px]">{s.label}</span>
              </Link>
            </li>
          );
        })}
      </ul>
      <div className="mt-auto flex flex-col items-center gap-1 pt-2">
        {settings ? (
          <Link href="/settings" className={`${RAIL_BTN} ${space.id === 'settings' ? RAIL_ON : ''}`} title="Settings" aria-current={space.id === 'settings' ? 'true' : undefined}>
            <Settings className="size-[18px]" aria-hidden /><span className="sr-only">Settings</span>
          </Link>
        ) : null}
        <UserMenu subject={subject} mode={mode} roles={roles} placement="rail" />
      </div>
    </nav>
  );
}

function SpacePanel({ space, path, owner, subject, newTask }: { space: Space; path: string; owner: string; subject: string | null; newTask: (e: MouseEvent) => void }) {
  const current = activeLink(path, space.links);
  return (
    <>
      <div className="flex h-12 shrink-0 items-center gap-1 pr-2.5 pl-5">
        <h2 className="flex-1 truncate text-title-sm font-semibold">{space.title}</h2>
        {space.id === 'home' ? (
          <Link href="/" onClick={newTask} className="btn-ghost !size-7 !p-0" title="New task" aria-label="New task"><SquarePen className="size-4" aria-hidden /></Link>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4 [scrollbar-width:thin]">
        <ul className="space-y-px">
          {space.links.map((l) => {
            const Icon = NAV_ICONS[l.icon];
            const on = current === l.href;
            return (
              <li key={l.href}>
                <Link href={l.href} aria-current={on ? 'page' : undefined} className="side-link">
                  <Icon className={`size-4 shrink-0 ${on ? 'text-ink dark:text-zinc-50' : ''}`} strokeWidth={on ? 2.1 : 1.8} aria-hidden />
                  <span className="flex-1 truncate">{l.label}</span>
                  {l.status === 'preview' ? <span className="rounded-[3px] bg-zinc-100 px-1 text-[11px] font-medium text-zinc-500 dark:bg-white/10 dark:text-zinc-400">Soon</span> : null}
                </Link>
              </li>
            );
          })}
        </ul>
        {space.id === 'home' && subject ? <Suspense><Recents owner={owner} path={path} /></Suspense> : null}
      </div>
    </>
  );
}

const PROJECT_FOLDERS_KEY = 'msn.sidebar.projectFolders';

/**
 * Workspace conversations, most recent first (stored in this browser, components/workspace/store.ts): a conversation
 * scoped to a project lives in that project's folder; the rest are listed under Recents.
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
        <section aria-labelledby="h-projects" className="mt-5">
          <p id="h-projects" className="side-label">Projects</p>
          <ul className="space-y-px">
            {[...byProject].map(([pid, threads]) => {
              const holdsCurrent = threads.some((t) => t.id === current);
              const open = folders[pid] ?? true;
              const running = threads.some((t) => t.streaming);
              return (
                <li key={pid} className="relative">
                  {/* The name opens the project (its chats + a composer to start one there); the icon folds the folder. */}
                  <Link href={`/projects/${encodeURIComponent(pid)}`} title={names.get(pid)}
                    aria-current={path === `/projects/${encodeURIComponent(pid)}` ? 'page' : undefined} className="side-link pl-9">
                    <span className="flex-1 truncate">{names.get(pid)}</span>
                    {!open && (holdsCurrent || running) ? <span className="size-1.5 rounded-full bg-brand-500" aria-label={running ? 'running' : 'contains current conversation'} /> : null}
                  </Link>
                  <button type="button" onClick={() => toggleFolder(pid, open)} aria-expanded={open}
                    aria-label={`${open ? 'Collapse' : 'Expand'} ${names.get(pid) ?? 'project'}`}
                    className="absolute top-1 left-1.5 rounded-md p-1 text-zinc-500 hover:bg-selected hover:text-ink dark:text-zinc-400 dark:hover:bg-selected-dark dark:hover:text-zinc-50">
                    {open ? <FolderOpen className="size-4" aria-hidden /> : <Folder className="size-4" aria-hidden />}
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
      <section aria-labelledby="h-recents" className="mt-5">
        <p id="h-recents" className="side-label">Recents</p>
        {items.length === 0 ? (
          <p className="px-3 py-1 text-caption text-zinc-500 dark:text-zinc-400">Your conversations with the agents show up here.</p>
        ) : loose.length === 0 ? (
          <p className="px-3 py-1 text-caption text-zinc-500 dark:text-zinc-400">Conversations without a project show up here.</p>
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
        className="absolute top-1 right-1 rounded-md p-1 text-zinc-400 opacity-0 transition-opacity hover:bg-selected hover:text-red-600 focus-visible:opacity-100 group-hover:opacity-100 dark:hover:bg-selected-dark">
        <Trash2 className="size-3.5" aria-hidden />
      </button>
    </li>
  );
}

/** Product mark: a four-point "nova". */
export function BrandMark({ className = 'size-5' }: { className?: string }) {
  return <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden><path d="M12 2.5c.5 4.4 2.3 7.1 9.5 9.5-7.2 2.4-9 5.1-9.5 9.5-.5-4.4-2.3-7.1-9.5-9.5 7.2-2.4 9-5.1 9.5-9.5Z" /></svg>;
}
