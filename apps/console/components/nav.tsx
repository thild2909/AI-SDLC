'use client';
/**
 * App shell: ChatGPT-style collapsible sidebar (flat #f9f9f9 rail, grey active row, sentence-case group labels) + main region. The AI Workspace is rendered full-bleed;
 * every other page gets the padded, max-width content column.
 */
import { Menu, PanelLeft, SquarePen, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { NAV_ICONS } from '@/components/icons';
import { NAV, isActive } from '@/lib/nav';
import { visibleNav } from '@/lib/permissions';
import { UserMenu } from '@/components/user-menu';

interface ShellProps { subject: string | null; mode: string | null; roles: string[]; children: ReactNode }

const COLLAPSE_KEY = 'msn.sidebar.collapsed';

export function AppShell({ subject, mode, roles, children }: ShellProps) {
  const path = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  useEffect(() => { setCollapsed(localStorage.getItem(COLLAPSE_KEY) === '1'); }, []);
  useEffect(() => { setMobileOpen(false); }, [path]);
  const toggle = () => setCollapsed((c) => { localStorage.setItem(COLLAPSE_KEY, c ? '0' : '1'); return !c; });
  const fullBleed = path === '/workspace' || path.startsWith('/workspace/');
  // RBAC: pages the user's roles cannot open (Administration, Audit, …) are not offered (lib/permissions).
  const groups = visibleNav(NAV, { roles });
  // Auth screens stand alone (no sidebar), centred like ChatGPT's sign-in.
  if (path === '/login' || path.startsWith('/login/')) {
    return <main id="main" className="flex min-h-dvh flex-col items-center justify-center px-4 py-12">{children}</main>;
  }

  return (
    <div className="flex h-dvh overflow-hidden">
      {/* mobile top bar */}
      <div className="fixed inset-x-0 top-0 z-30 flex h-12 items-center justify-between border-b border-line bg-canvas px-3 md:hidden dark:border-line-dark dark:bg-canvas-dark">
        <Brand />
        <button type="button" className="btn-ghost" aria-expanded={mobileOpen} aria-controls="sidebar" onClick={() => setMobileOpen((v) => !v)}>
          {mobileOpen ? <X className="size-5" aria-hidden /> : <Menu className="size-5" aria-hidden />}<span className="sr-only">Menu</span>
        </button>
      </div>
      {mobileOpen ? <div className="fixed inset-0 z-30 bg-black/30 md:hidden" aria-hidden onClick={() => setMobileOpen(false)} /> : null}

      <nav
        id="sidebar" aria-label="Main"
        className={`fixed inset-y-0 left-0 z-40 flex flex-col border-r border-line bg-sidebar transition-[width,transform] duration-200 dark:border-line-dark dark:bg-sidebar-dark md:static md:translate-x-0 ${mobileOpen ? 'translate-x-0' : '-translate-x-full'} ${collapsed ? 'md:w-[60px]' : 'md:w-[260px]'} w-[260px]`}
      >
        <div className={`flex h-14 shrink-0 items-center ${collapsed ? 'md:justify-center' : 'justify-between'} px-2 pl-3`}>
          <span className={collapsed ? 'md:hidden' : ''}><Brand /></span>
          <button type="button" className="btn-ghost hidden md:inline-flex" onClick={toggle} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
            <PanelLeft className="size-[18px] text-zinc-500" aria-hidden />
          </button>
        </div>

        <div className="border-b border-line px-2 pb-2 dark:border-line-dark">
          <Link href="/" title="New task"
            className={`flex items-center gap-2.5 rounded-lg px-2 py-2 text-sm text-ink no-underline transition-colors hover:bg-hover hover:no-underline dark:text-zinc-100 dark:hover:bg-hover-dark ${collapsed ? 'md:justify-center' : ''}`}>
            <SquarePen className="size-[18px] shrink-0" aria-hidden /><span className={collapsed ? 'md:sr-only' : ''}>New task</span>
          </Link>
        </div>

        <div className="scroll-thin flex-1 overflow-y-auto px-2 pb-3">
          {groups.map((g) => (
            <div key={g.id} className="mt-5 first:mt-2">
              {g.label ? <p className={`eyebrow mb-1.5 px-2 ${collapsed ? 'md:hidden' : ''}`}>{g.label}</p> : null}
              <ul className="space-y-px">
                {g.links.map((l) => {
                  const Icon = NAV_ICONS[l.icon];
                  const on = isActive(path, l.href);
                  return (
                    <li key={l.href}>
                      <Link
                        href={l.href} aria-current={on ? 'page' : undefined} title={l.label}
                        className={`flex items-center gap-2.5 rounded-lg px-2 py-2 text-sm text-ink no-underline transition-colors hover:no-underline dark:text-zinc-100 ${collapsed ? 'md:justify-center' : ''} ${on ? 'bg-hover dark:bg-hover-dark' : 'hover:bg-hover dark:hover:bg-hover-dark'}`}
                      >
                        <Icon className="size-[18px] shrink-0" strokeWidth={1.75} aria-hidden />
                        <span className={`flex-1 truncate ${collapsed ? 'md:sr-only' : ''}`}>{l.label}</span>
                        {l.status === 'preview' ? <span className={`new-badge ${collapsed ? 'md:hidden' : ''}`}>Soon</span> : null}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>

        <UserMenu subject={subject} mode={mode} roles={roles} collapsed={collapsed} />
      </nav>

      <main id="main" className="relative min-w-0 flex-1 overflow-y-auto pt-12 md:pt-0">
        {fullBleed ? children : <div className="mx-auto w-full max-w-7xl p-4 md:p-8">{children}</div>}
      </main>
    </div>
  );
}

function Brand() {
  return (
    <Link href="/" className="flex items-center gap-2 text-ink no-underline hover:no-underline dark:text-white">
      <span className="grid size-6 place-items-center rounded-md bg-ink text-[11px] font-bold text-white dark:bg-white dark:text-ink" aria-hidden>M</span>
      <span className="text-[17px] font-semibold tracking-tight">MSN AI SDLC</span>
    </Link>
  );
}
