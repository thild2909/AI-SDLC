'use client';
/**
 * App shell: dark navy navigation rail (grouped sections, cobalt marker on the current page, collapsible to icons on
 * desktop, a slide-in drawer below md) + main region on the light page surface. The AI Workspace is rendered
 * full-bleed; every other page gets the padded, max-width content column.
 */
import { Menu, PanelLeftClose, PanelLeftOpen, SquarePen, X } from 'lucide-react';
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
  useEffect(() => {
    if (!mobileOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMobileOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mobileOpen]);
  const toggle = () => setCollapsed((c) => { localStorage.setItem(COLLAPSE_KEY, c ? '0' : '1'); return !c; });
  const fullBleed = path === '/workspace' || path.startsWith('/workspace/');
  // RBAC: pages the user's roles cannot open (Administration, Audit, …) are not offered (lib/permissions).
  const groups = visibleNav(NAV, { roles });
  // Auth screens stand alone (no navigation), centred.
  if (path === '/login' || path.startsWith('/login/')) {
    return <main id="main" className="flex min-h-dvh flex-col items-center justify-center px-4 py-12">{children}</main>;
  }

  return (
    <div className="flex h-dvh overflow-hidden">
      {/* mobile top bar */}
      <div className="fixed inset-x-0 top-0 z-30 flex h-12 items-center justify-between border-b border-rail-line bg-rail px-3 md:hidden dark:bg-rail-dark">
        <Brand />
        <button type="button" className="inline-flex items-center rounded-md p-1.5 text-rail-text hover:bg-white/10 hover:text-white" aria-expanded={mobileOpen} aria-controls="sidebar" onClick={() => setMobileOpen((v) => !v)}>
          {mobileOpen ? <X className="size-5" aria-hidden /> : <Menu className="size-5" aria-hidden />}<span className="sr-only">Menu</span>
        </button>
      </div>
      {mobileOpen ? <div className="fixed inset-0 z-30 bg-zinc-950/50 backdrop-blur-[2px] md:hidden" aria-hidden onClick={() => setMobileOpen(false)} /> : null}

      <nav
        id="sidebar" aria-label="Main"
        className={`fixed inset-y-0 left-0 z-40 flex w-[264px] max-w-[85vw] flex-col bg-rail text-rail-text transition-[width,transform] duration-200 dark:border-r dark:border-rail-line dark:bg-rail-dark md:static md:max-w-none md:translate-x-0 ${mobileOpen ? 'translate-x-0 shadow-2xl' : '-translate-x-full'} ${collapsed ? 'md:w-[64px]' : 'md:w-[248px]'}`}
      >
        <div className={`flex h-14 shrink-0 items-center gap-2 px-3 ${collapsed ? 'md:justify-center md:px-0' : 'justify-between'}`}>
          <span className={collapsed ? 'md:hidden' : ''}><Brand /></span>
          <button type="button" className="hidden rounded-md p-1.5 text-rail-muted transition-colors hover:bg-white/10 hover:text-white md:inline-flex" onClick={toggle} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
            {collapsed ? <PanelLeftOpen className="size-[18px]" aria-hidden /> : <PanelLeftClose className="size-[18px]" aria-hidden />}
          </button>
        </div>

        <div className="px-3 pb-3">
          <Link href="/" title="New task"
            className={`flex items-center gap-2.5 rounded-lg border border-white/10 bg-white/[0.06] px-2.5 py-2 text-[13.5px] font-medium text-white no-underline transition-colors hover:border-white/20 hover:bg-white/10 hover:no-underline ${collapsed ? 'md:justify-center md:px-0' : ''}`}>
            <SquarePen className="size-[17px] shrink-0 text-brand-300" aria-hidden /><span className={collapsed ? 'md:sr-only' : ''}>New task</span>
          </Link>
        </div>

        <div className="scroll-thin flex-1 overflow-y-auto px-3 pb-4 [scrollbar-color:#2a3850_transparent]">
          {groups.map((g) => (
            <div key={g.id} className="mt-5 first:mt-1">
              {g.label ? (
                <p className={`mb-1 px-2.5 text-[11.5px] font-medium tracking-[0.01em] text-rail-muted ${collapsed ? 'md:hidden' : ''}`}>{g.label}</p>
              ) : null}
              {g.label && collapsed ? <hr className="mx-2 mb-2 hidden border-rail-line md:block" aria-hidden /> : null}
              <ul className="space-y-px">
                {g.links.map((l) => {
                  const Icon = NAV_ICONS[l.icon];
                  const on = isActive(path, l.href);
                  return (
                    <li key={l.href}>
                      <Link href={l.href} aria-current={on ? 'page' : undefined} title={l.label}
                        className={`rail-link ${collapsed ? 'md:justify-center md:px-0' : ''}`}>
                        <Icon className={`size-[17px] shrink-0 ${on ? 'text-brand-300' : 'text-rail-muted'}`} strokeWidth={1.75} aria-hidden />
                        <span className={`flex-1 truncate ${collapsed ? 'md:sr-only' : ''}`}>{l.label}</span>
                        {l.status === 'preview' ? <span className={`rounded px-1.5 py-px text-[10.5px] font-medium text-rail-muted ring-1 ring-rail-line ring-inset ${collapsed ? 'md:hidden' : ''}`}>Soon</span> : null}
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
        {fullBleed ? children : <div className="mx-auto w-full max-w-[1360px] px-4 py-6 sm:px-6 md:px-8 md:py-8">{children}</div>}
      </main>
    </div>
  );
}

/** Product mark: a four-point "nova" in cobalt on the navy rail, then the product name. */
function Brand() {
  return (
    <Link href="/" className="flex items-center gap-2.5 text-white no-underline hover:no-underline">
      <span className="grid size-7 place-items-center rounded-lg bg-brand-600 shadow-[inset_0_1px_0_rgb(255_255_255/0.2)]" aria-hidden>
        <svg viewBox="0 0 24 24" className="size-4 text-white" fill="currentColor"><path d="M12 2c.5 4.6 2.4 7.5 10 10-7.6 2.5-9.5 5.4-10 10-.5-4.6-2.4-7.5-10-10 7.6-2.5 9.5-5.4 10-10Z" /></svg>
      </span>
      <span className="font-display text-[15px] font-semibold tracking-[-0.01em]">MSN AI SDLC</span>
    </Link>
  );
}
