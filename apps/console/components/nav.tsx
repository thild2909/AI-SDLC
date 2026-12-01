'use client';
/**
 * App shell: collapsible sidebar (Manus/Lovable-style) + main region. The AI Workspace is rendered full-bleed;
 * every other page gets the padded, max-width content column.
 */
import { Menu, PanelLeftClose, PanelLeftOpen, Plus, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { NAV_ICONS } from '@/components/icons';
import { NAV, isActive } from '@/lib/nav';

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

  return (
    <div className="flex h-dvh overflow-hidden">
      {/* mobile top bar */}
      <div className="fixed inset-x-0 top-0 z-30 flex h-12 items-center justify-between border-b border-zinc-200 bg-white/90 px-3 backdrop-blur md:hidden dark:border-zinc-800 dark:bg-zinc-950/90">
        <Brand />
        <button type="button" className="btn-ghost" aria-expanded={mobileOpen} aria-controls="sidebar" onClick={() => setMobileOpen((v) => !v)}>
          {mobileOpen ? <X className="size-5" aria-hidden /> : <Menu className="size-5" aria-hidden />}<span className="sr-only">Menu</span>
        </button>
      </div>
      {mobileOpen ? <div className="fixed inset-0 z-30 bg-black/30 md:hidden" aria-hidden onClick={() => setMobileOpen(false)} /> : null}

      <nav
        id="sidebar" aria-label="Main"
        className={`fixed inset-y-0 left-0 z-40 flex flex-col border-r border-zinc-200 bg-zinc-100/80 backdrop-blur transition-[width,transform] duration-200 dark:border-zinc-800 dark:bg-zinc-900/80 md:static md:translate-x-0 ${mobileOpen ? 'translate-x-0' : '-translate-x-full'} ${collapsed ? 'md:w-16' : 'md:w-64'} w-64`}
      >
        <div className={`flex h-14 shrink-0 items-center ${collapsed ? 'md:justify-center' : 'justify-between'} px-3`}>
          <span className={collapsed ? 'md:hidden' : ''}><Brand /></span>
          <button type="button" className="btn-ghost hidden md:inline-flex" onClick={toggle} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
            {collapsed ? <PanelLeftOpen className="size-4" aria-hidden /> : <PanelLeftClose className="size-4" aria-hidden />}
          </button>
        </div>

        <div className="px-3 pb-2">
          <Link href="/" className={`btn-brand w-full ${collapsed ? 'md:px-0' : ''}`} title="New task">
            <Plus className="size-4" aria-hidden /><span className={collapsed ? 'md:sr-only' : ''}>New task</span>
          </Link>
        </div>

        <div className="scroll-thin flex-1 overflow-y-auto px-2 pb-3">
          {NAV.map((g) => (
            <div key={g.id} className="mt-3 first:mt-1">
              {g.label ? <p className={`eyebrow mb-1 px-2 ${collapsed ? 'md:hidden' : ''}`}>{g.label}</p> : null}
              <ul className="space-y-0.5">
                {g.links.map((l) => {
                  const Icon = NAV_ICONS[l.icon];
                  const on = isActive(path, l.href);
                  return (
                    <li key={l.href}>
                      <Link
                        href={l.href} aria-current={on ? 'page' : undefined} title={l.label}
                        className={`group flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm no-underline transition-colors hover:no-underline ${collapsed ? 'md:justify-center' : ''} ${on ? 'bg-white font-medium text-zinc-900 shadow-xs ring-1 ring-zinc-200 dark:bg-zinc-800 dark:text-white dark:ring-zinc-700' : 'text-zinc-600 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100'}`}
                      >
                        <Icon className={`size-4 shrink-0 ${on ? 'text-brand-600 dark:text-brand-400' : ''}`} aria-hidden />
                        <span className={`flex-1 truncate ${collapsed ? 'md:sr-only' : ''}`}>{l.label}</span>
                        {l.status === 'preview' ? <span className={`rounded bg-zinc-200 px-1 text-[10px] font-medium text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300 ${collapsed ? 'md:hidden' : ''}`}>soon</span> : null}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>

        <div className={`flex shrink-0 items-center gap-2 border-t border-zinc-200 p-3 text-xs dark:border-zinc-800 ${collapsed ? 'md:justify-center' : ''}`}>
          <span className="grid size-8 shrink-0 place-items-center rounded-full bg-gradient-to-br from-brand-500 to-indigo-600 text-sm font-semibold text-white" aria-hidden>
            {(subject ?? '?').slice(0, 1).toUpperCase()}
          </span>
          <div className={`min-w-0 ${collapsed ? 'md:hidden' : ''}`}>
            {subject ? (
              <>
                <p className="truncate font-medium">{subject}</p>
                <p className="muted truncate">{mode === 'dev' ? 'dev token' : 'OIDC'} · {roles.join(', ') || 'no roles'}</p>
              </>
            ) : <p className="muted">Not signed in</p>}
          </div>
          {subject && mode !== 'dev' ? (
            <form method="post" action="/api/auth/logout" className={`ml-auto ${collapsed ? 'md:hidden' : ''}`}>
              <button className="btn-ghost px-2 text-xs">Sign out</button>
            </form>
          ) : null}
        </div>
      </nav>

      <main id="main" className="min-w-0 flex-1 overflow-y-auto pt-12 md:pt-0">
        {fullBleed ? children : <div className="mx-auto w-full max-w-7xl p-4 md:p-8">{children}</div>}
      </main>
    </div>
  );
}

function Brand() {
  return (
    <Link href="/" className="flex items-center gap-2 font-semibold text-zinc-900 no-underline hover:no-underline dark:text-white">
      <span className="grid size-7 place-items-center rounded-lg bg-gradient-to-br from-brand-500 via-indigo-500 to-pink-500 text-xs font-bold text-white shadow-sm" aria-hidden>M</span>
      <span className="text-sm">MSN AI SDLC</span>
    </Link>
  );
}
