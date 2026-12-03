'use client';
/**
 * App shell, Claude-style sidebar on the quiet app background: brand + collapse toggle, the primary links,
 * collapsible Engineering / AI Operations groups, then Pinned projects (sidebar-chats.tsx; conversations are listed on the Workspace page),
 * the account row at the foot. Collapsible to icons on desktop, a slide-in drawer below md.
 * The page sits on a rounded content card next to it: a 48px header bar (breadcrumb) over the scrolling body.
 */
import { ChevronDown, ChevronRight, Menu, PanelLeftClose, PanelLeftOpen, Plus, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Suspense, useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { NAV_ICONS } from '@/components/icons';
import { NAV, activeLink, type NavGroup, type NavLink } from '@/lib/nav';
import { canAccessRoute, visibleNav } from '@/lib/permissions';
import { trpc } from '@/lib/trpc/react';
import { UserMenu } from '@/components/user-menu';
import { SidebarChats } from '@/components/sidebar-chats';
import { EngineeringProjectPicker } from '@/components/engineering/project-scope';
import { isProjectScopedRoute } from '@/lib/project-scope';

interface ShellProps { /** tenant:user — key of this browser's conversation store (Pinned). */ owner?: string; subject: string | null; mode: string | null; roles: string[]; children: ReactNode }

const COLLAPSE_KEY = 'msn.sidebar.collapsed';
const GROUPS_KEY = 'msn.sidebar.groups';
export const NEW_TASK_EVENT = 'msn:new-task';

/** Sidebar row: ink text on the app background; hover / current = a slightly darker grey key. */
const ROW = 'relative flex min-h-8 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-body text-zinc-800 no-underline transition-colors hover:bg-rail-accent hover:text-ink hover:no-underline focus-visible:outline-2 focus-visible:outline-ring aria-[current=page]:bg-rail-accent aria-[current=page]:font-medium aria-[current=page]:text-ink dark:text-zinc-200 dark:hover:bg-rail-accent-dark dark:hover:text-zinc-50 dark:aria-[current=page]:bg-rail-accent-dark dark:aria-[current=page]:text-zinc-50';
const LABEL = 'flex h-7 w-full items-center gap-1 rounded-md px-2.5 text-caption font-medium text-zinc-500 transition-colors hover:text-ink dark:text-zinc-400 dark:hover:text-zinc-50';

/** Settings / account pages: named in the header bar, reached from the account menu. */
const ACCOUNT_LINKS: NavLink[] = [
  { href: '/profile', label: 'Profile', icon: 'settings' },
  { href: '/account', label: 'Account & security', icon: 'policies' },
  { href: '/settings/assistant', label: 'Personalization', icon: 'workspace' },
  { href: '/settings', label: 'Settings', icon: 'settings' },
  { href: '/admin', label: 'Administration', icon: 'admin' },
];
/** Routes that belong to a group without being one of its links (for the header breadcrumb). */
const GROUP_OF_PREFIX: [string, string, string][] = [['/tasks', 'Work Items', '/work'], ['/traceability', 'Work Items', '/work'], ['/knowledge', 'Knowledge & Memory', '/memory']];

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
  const fullBleed = path === '/workspace' || path.startsWith('/workspace/') || path === '/work/new' || /^\/work\/[^/]+\/(graph|deliverables)$/.test(path) || /^\/reviews\/projects\/[^/]+$/.test(path);
  // RBAC: pages the user's roles cannot open (Administration, Audit, …) are not offered (lib/permissions).
  const groups = visibleNav(NAV, { roles }).filter((g) => g.placement !== 'account');
  const inboxAllowed = !!subject && canAccessRoute({ roles }, '/inbox');
  const inbox = trpc.inbox.list.useQuery({ status: 'open', limit: 50 }, { enabled: inboxAllowed, refetchInterval: 60_000, staleTime: 30_000, retry: false });
  const inboxCount = inbox.data?.items.length ?? 0;
  // Auth screens stand alone (no navigation), centred.
  if (path === '/login' || path.startsWith('/login/')) {
    return <main id="main" className="flex min-h-dvh flex-col items-center justify-center bg-page px-4 py-12 dark:bg-page-dark">{children}</main>;
  }
  // Already on "/": a same-URL Link is a no-op, so ask the home prompt to reset instead (components/home-prompt.tsx).
  const newTask = (e: MouseEvent) => {
    if (path !== '/') return;
    e.preventDefault();
    setMobileOpen(false);
    window.dispatchEvent(new Event(NEW_TASK_EVENT));
  };
  const crumbs = breadcrumb(path, groups);
  // Engineering pages share one project choice, picked here in the header (lib/project-scope.ts).
  const scoped = isProjectScopedRoute(path);

  return (
    <div className="flex h-dvh overflow-hidden bg-page dark:bg-page-dark">
      {/* mobile top bar */}
      <div className="fixed inset-x-0 top-0 z-30 flex h-12 items-center gap-2 border-b border-line bg-content px-2 md:hidden dark:border-line-dark dark:bg-content-dark">
        <button type="button" className="btn-ghost !size-8 !p-0" aria-expanded={mobileOpen} aria-controls="sidebar" onClick={() => setMobileOpen((v) => !v)}>
          {mobileOpen ? <X className="size-[18px]" aria-hidden /> : <Menu className="size-[18px]" aria-hidden />}<span className="sr-only">Menu</span>
        </button>
        <Crumbs items={crumbs} />
        {scoped ? <Suspense><EngineeringProjectPicker className="ml-auto max-w-44" /></Suspense> : null}
        <Link href="/" onClick={newTask} className={`btn-ghost !size-8 !p-0 ${scoped ? '' : 'ml-auto'}`} aria-label="New task"><Plus className="size-[18px]" aria-hidden /></Link>
      </div>
      {mobileOpen ? <div className="fixed inset-0 z-30 bg-black/10 backdrop-blur-[2px] md:hidden" aria-hidden onClick={() => setMobileOpen(false)} /> : null}

      <nav
        id="sidebar" aria-label="Main"
        className={`fixed inset-y-0 left-0 z-40 flex w-[272px] max-w-[85vw] flex-col bg-page transition-[width,transform] duration-200 ease-out md:relative md:z-30 md:max-w-none md:translate-x-0 dark:bg-page-dark ${mobileOpen ? 'translate-x-0 shadow-float' : '-translate-x-full'} ${collapsed ? 'md:w-[56px]' : 'md:w-[264px]'}`}
      >
        <div className={`flex h-14 shrink-0 items-center gap-2 pr-2 pl-4 ${collapsed ? 'md:justify-center md:px-0' : 'justify-between'}`}>
          <span className={collapsed ? 'md:hidden' : ''}><Brand /></span>
          <button type="button" className="hidden size-8 place-items-center rounded-lg text-zinc-500 transition-colors hover:bg-rail-accent hover:text-ink md:grid dark:text-zinc-400 dark:hover:bg-rail-accent-dark dark:hover:text-zinc-50" onClick={toggle} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
            {collapsed ? <PanelLeftOpen className="size-[18px]" aria-hidden /> : <PanelLeftClose className="size-[18px]" aria-hidden />}
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pb-3 [scrollbar-color:transparent_transparent] [scrollbar-width:thin] hover:[scrollbar-color:rgb(0_0_0/0.14)_transparent] dark:hover:[scrollbar-color:rgb(255_255_255/0.14)_transparent]">
          {groups.map((g) => {
            const holdsCurrent = activeLink(path, g.links) !== null;
            const open = !g.label || collapsed || (openGroups[g.id] ?? true);
            return (
              <div key={g.id} className={g.label ? 'mt-5' : ''}>
                {g.label ? (
                  collapsed ? <hr className="mx-2 my-2 hidden border-line md:block dark:border-line-dark" aria-hidden /> : null
                ) : null}
                {g.label ? (
                  <button type="button" onClick={() => toggleGroup(g.id, open)} aria-expanded={open} className={`${LABEL} ${collapsed ? 'md:hidden' : ''}`}>
                    <span>{g.label}</span>
                    <ChevronDown className={`size-3.5 shrink-0 transition-transform duration-150 ${open ? '' : '-rotate-90'}`} aria-hidden />
                    {!open && holdsCurrent ? <span className="ml-auto size-1.5 rounded-full bg-brand-500" aria-label="contains current page" /> : null}
                  </button>
                ) : null}
                {open ? <GroupLinks group={g} path={path} collapsed={collapsed} inboxCount={inboxCount} /> : null}
              </div>
            );
          })}
          {/* Conversations (Claude-style): hidden while the sidebar is collapsed to icons. */}
          {subject && owner && canAccessRoute({ roles }, '/workspace') ? (
            <div className={collapsed ? 'md:hidden' : ''}>
              <Suspense><SidebarChats owner={owner} canSeeProjects={canAccessRoute({ roles }, '/projects')} onNavigate={() => setMobileOpen(false)} /></Suspense>
            </div>
          ) : null}
        </div>

        <div className={`shrink-0 px-2 pb-2 ${collapsed ? 'md:flex md:justify-center' : ''}`}>
          <UserMenu subject={subject} mode={mode} roles={roles} placement={collapsed ? 'rail' : 'footer'} />
        </div>
      </nav>

      <div className="flex min-w-0 flex-1 flex-col pt-12 md:pt-2 md:pr-2 md:pb-2">
        <main id="main" className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-content md:rounded-xl md:shadow-card md:ring-1 md:ring-line dark:bg-content-dark dark:md:ring-line-dark">
          {fullBleed ? null : (
            <header className="hidden h-12 shrink-0 items-center gap-2 border-b border-line px-4 md:flex dark:border-line-dark">
              <Crumbs items={crumbs} />
              {scoped ? <Suspense><EngineeringProjectPicker className="ml-auto" /></Suspense> : null}
            </header>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto">
            {fullBleed ? children : <div className="w-full px-4 py-6 sm:px-6 md:py-8">{children}</div>}
          </div>
        </main>
      </div>
    </div>
  );
}

/** Header breadcrumb: group › page, from the most specific nav link that owns the path. */
function breadcrumb(path: string, groups: NavGroup[]): { label: string; href?: string }[] {
  for (const g of groups) {
    const hit = activeLink(path, g.links);
    if (hit) {
      const l = g.links.find((x) => x.href === hit)!;
      const label = l.label.replace(/^\d+\.\s*/, '');
      return g.label ? [{ label: g.label, href: g.links[0]!.href }, { label }] : [{ label }];
    }
  }
  const acc = activeLink(path, ACCOUNT_LINKS);
  if (acc) return [{ label: ACCOUNT_LINKS.find((x) => x.href === acc)!.label }];
  const pre = GROUP_OF_PREFIX.find(([p]) => path === p || path.startsWith(`${p}/`));
  if (pre) return [{ label: pre[1], href: pre[2] }];
  return [{ label: 'MSN AI SDLC' }];
}

function Crumbs({ items }: { items: { label: string; href?: string }[] }) {
  return (
    <nav aria-label="Location" className="flex min-w-0 items-center gap-1.5 text-body">
      {items.map((c, i) => {
        const last = i === items.length - 1;
        return (
          <span key={i} className="flex min-w-0 items-center gap-1.5">
            {i > 0 ? <ChevronRight className="size-3 shrink-0 text-faint dark:text-faint-dark" aria-hidden /> : null}
            {c.href && !last
              ? <Link href={c.href} className="shrink-0 text-zinc-500 no-underline hover:text-ink hover:no-underline dark:text-zinc-400 dark:hover:text-zinc-50">{c.label}</Link>
              : <span className={`truncate ${last ? 'font-medium text-ink dark:text-zinc-50' : 'text-zinc-500 dark:text-zinc-400'}`}>{c.label}</span>}
          </span>
        );
      })}
    </nav>
  );
}

function GroupLinks({ group, path, collapsed, inboxCount }: { group: NavGroup; path: string; collapsed: boolean; inboxCount: number }) {
  return (
    <ul className="space-y-px">
      {group.links.map((l) => {
        const Icon = NAV_ICONS[l.icon];
        const on = activeLink(path, group.links) === l.href; // most specific link wins (/context-models vs /context-models/prompt-logs; /reviews → "5. Development")
        const badge = l.href === '/inbox' && inboxCount > 0 ? (inboxCount >= 50 ? '50+' : String(inboxCount)) : null;
        return (
          <li key={l.href}>
            <Link href={l.href} aria-current={on ? 'page' : undefined} title={l.label}
              className={`${ROW} ${collapsed ? 'md:justify-center md:px-0' : ''}`}>
              <Icon className="size-[18px] shrink-0" strokeWidth={on ? 2 : 1.75} aria-hidden />
              <span className={`flex-1 truncate ${collapsed ? 'md:sr-only' : ''}`}>{l.label}</span>
              {badge ? (
                <span className={`inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-brand-600 px-1 text-[10px] leading-none font-medium tabular-nums text-white dark:bg-brand-500 ${collapsed ? 'md:absolute md:top-0.5 md:right-0.5' : ''}`}>
                  {badge}<span className="sr-only"> open</span>
                </span>
              ) : null}
              {l.status === 'preview' ? <span className={`rounded-[3px] bg-zinc-200/70 px-1 text-[11px] font-medium text-zinc-500 dark:bg-white/10 dark:text-zinc-400 ${collapsed ? 'md:hidden' : ''}`}>Soon</span> : null}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/** Product mark (a four-point "nova") + name. */
function Brand() {
  return (
    <Link href="/" className="flex items-center gap-2 text-ink no-underline hover:no-underline dark:text-zinc-50">
      <BrandMark className="size-5 text-brand-600 dark:text-brand-400" />
      <span className="text-[17px] font-semibold tracking-[-0.01em]">MSN AI SDLC</span>
    </Link>
  );
}

export function BrandMark({ className = 'size-5' }: { className?: string }) {
  return <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden><path d="M12 2.5c.5 4.4 2.3 7.1 9.5 9.5-7.2 2.4-9 5.1-9.5 9.5-.5-4.4-2.3-7.1-9.5-9.5 7.2-2.4 9-5.1 9.5-9.5Z" /></svg>;
}
